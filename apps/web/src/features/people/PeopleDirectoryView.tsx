import type {
  PersonDirectoryItem,
  PersonDuplicateSuggestion,
  PersonKind,
  PersonStatus,
} from "@dopusk/contract";
import {
  Button,
  Checkbox,
  CountBadge,
  EmptyState,
  FilterSelect,
  FiltersButton,
  FiltersDrawer,
  GroupHeader,
  PageHead,
  Panel,
  PanelBody,
  PanelFooter,
  PanelHeader,
  SearchIcon,
  SelectField,
  SkeletonRows,
  StatusBadge,
  type SummaryProps,
  Tag,
} from "@dopusk/ui";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { createColumnHelper, tableFeatures, useTable } from "@tanstack/react-table";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import { SpaHrefLink } from "../../lib/SpaHrefLink";
import {
  effectiveSettingsQueryOptions,
  meQueryOptions,
  peopleDuplicatesQueryOptions,
  peopleListQueryOptions,
} from "../../services";
import { PersonLink } from "../links";
import { formatCountWithMore, ShowMoreButton } from "../lists/ShowMoreButton";
import { useInfiniteList } from "../lists/useInfiniteList";
import { BlockErrorState, LostConnectionBanner, NoAccessState } from "../shell/StateScreens";
import { getDirectoryLeadKey, getPersonKindLabelKey, getPersonStatusBadge } from "./peopleHelpers";

export type PeopleStatusFilter = "all" | PersonStatus;
export type PeopleKindFilter = "all" | PersonKind;

export interface PeopleDirectoryViewProps {
  queryText: string;
  statusFilter: PeopleStatusFilter;
  kindFilter: PeopleKindFilter;
  showOffboarded: boolean;
  showMerged: boolean;
  onQueryChange: (nextQuery: string | undefined) => void;
  onStatusChange: (nextStatus: PeopleStatusFilter) => void;
  onKindChange: (nextKind: PeopleKindFilter) => void;
  onShowOffboardedChange: (nextShow: boolean) => void;
  onShowMergedChange: (nextShow: boolean) => void;
  onResetFilters: () => void;
}

const peopleTableFeatures = tableFeatures({});
const columnHelper = createColumnHelper<typeof peopleTableFeatures, PersonDirectoryItem>();

const STATUS_ORDER: Record<PersonStatus, number> = {
  active: 0,
  pending: 1,
  disabled: 2,
};

function pickMergePair(
  suggestion: PersonDuplicateSuggestion,
  myPersonId: number | undefined,
): { target: PersonDirectoryItem; source: PersonDirectoryItem; canOpenMerge: boolean } {
  const { leftPerson, rightPerson } = suggestion;
  const canKeepLeft = leftPerson.status !== "disabled" && leftPerson.id !== myPersonId;
  const canKeepRight = rightPerson.status !== "disabled" && rightPerson.id !== myPersonId;
  const preferRight =
    (!canKeepLeft && canKeepRight) ||
    (canKeepLeft && canKeepRight && leftPerson.kind === "legacy" && rightPerson.kind !== "legacy");
  const target = preferRight ? rightPerson : leftPerson;
  const source = preferRight ? leftPerson : rightPerson;
  return {
    target,
    source,
    canOpenMerge: target.status !== "disabled" && target.id !== myPersonId,
  };
}

const peopleColumnClass = (columnId: string): string | undefined => {
  switch (columnId) {
    case "person":
      return "col-main";
    case "login":
      return "people-col-login";
    case "kind":
    case "status":
      return "col-fit";
    case "owner":
      return "people-col-owner col-p-low";
    case "department":
      return "people-col-department";
    case "email":
      return "people-col-email";
    default:
      return undefined;
  }
};

export function PeopleDirectoryView({
  queryText,
  statusFilter,
  kindFilter,
  showOffboarded,
  showMerged,
  onQueryChange,
  onStatusChange,
  onKindChange,
  onShowOffboardedChange,
  onShowMergedChange,
  onResetFilters,
}: PeopleDirectoryViewProps) {
  const { t, locale } = useI18n();
  const [filtersOpen, setFiltersOpen] = useState(false);

  const meQuery = useQuery(meQueryOptions());
  const me = meQuery.data;
  const isAdmin = me?.role === "admin";
  const settingsQuery = useQuery(effectiveSettingsQueryOptions());
  const settings = settingsQuery.data;
  const duplicatesQuery = useQuery({
    ...peopleDuplicatesQueryOptions(),
    enabled: isAdmin,
  });
  const duplicateSuggestions = isAdmin ? (duplicatesQuery.data?.items ?? []) : [];

  const normalizedQuery = queryText.trim();
  const apiStatus = statusFilter === "all" ? undefined : statusFilter;
  const apiKind = kindFilter === "all" ? undefined : kindFilter;

  const getPersonKey = useCallback((person: PersonDirectoryItem) => person.id, []);
  const {
    query: peopleQuery,
    items: loadedPeople,
    canLoadMore,
  } = useInfiniteList({
    getOptions: (cursor) =>
      peopleListQueryOptions({
        q: normalizedQuery || undefined,
        status: apiStatus,
        kind: apiKind,
        includeMerged: showMerged ? true : undefined,
        cursor,
      }),
    getItemKey: getPersonKey,
  });

  const summaryPeople = useInfiniteList({
    getOptions: (cursor) => peopleListQueryOptions({ cursor }),
    getItemKey: getPersonKey,
    enabled: Boolean(normalizedQuery || apiStatus || apiKind),
  });

  const includeDisabled = showOffboarded || statusFilter === "disabled";
  const hasActiveFilters =
    normalizedQuery.length > 0 ||
    statusFilter !== "all" ||
    kindFilter !== "all" ||
    showOffboarded ||
    showMerged;

  const tableScrollRef = useRef<HTMLDivElement>(null);
  const filterResetKey = `${normalizedQuery}|${statusFilter}|${kindFilter}|${showOffboarded}|${showMerged}`;
  useEffect(() => {
    void filterResetKey;
    if (tableScrollRef.current) {
      tableScrollRef.current.scrollLeft = 0;
    }
  }, [filterResetKey]);

  const visiblePeople = useMemo(() => {
    const filtered = loadedPeople.filter((person) => {
      if (person.mergedInto) return showMerged;
      if (person.status === "disabled") return includeDisabled;
      return true;
    });
    return [...filtered].sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status]);
  }, [loadedPeople, includeDisabled, showMerged]);

  const statusCounts = useMemo(() => {
    const counts: Record<PersonStatus, number> = {
      active: 0,
      pending: 0,
      disabled: 0,
    };
    for (const person of visiblePeople) {
      counts[person.status] += 1;
    }
    return counts;
  }, [visiblePeople]);

  const nonEmptyStatusGroups = useMemo(() => {
    return (["active", "pending", "disabled"] as const).filter(
      (status) => statusCounts[status] > 0,
    );
  }, [statusCounts]);

  const showGroupHeaders = visiblePeople.length >= 7 && nonEmptyStatusGroups.length > 1;

  const summary = useMemo<SummaryProps>(() => {
    const label = t("people.title");
    if (summaryPeople.query.isLoading) return { state: "loading", label };
    const activePeople = summaryPeople.items.filter((p) => p.status === "active");
    if (summaryPeople.query.isError || activePeople.length === 0) {
      return { state: "unavailable", label };
    }

    const employees = activePeople.filter(
      (p) => p.kind === "employee" || p.kind === "legacy",
    ).length;
    return {
      state: "ready",
      label,
      figure: formatCountWithMore(activePeople.length, summaryPeople.canLoadMore, t),
      unit: t("people.summary.unit"),
      segments: summaryPeople.canLoadMore
        ? undefined
        : [
            { tone: "ink", value: employees, label: t("people.summary.employees") },
            {
              tone: "neutral",
              value: activePeople.length - employees,
              label: t("people.summary.otherKinds"),
            },
          ],
    };
  }, [
    summaryPeople.items,
    summaryPeople.canLoadMore,
    summaryPeople.query.isError,
    summaryPeople.query.isLoading,
    t,
  ]);

  const showOwnerColumn =
    kindFilter === "service" ||
    visiblePeople.some((person) => person.kind === "service" || person.owner !== undefined);

  const columns = useMemo(() => {
    const base = [
      columnHelper.display({
        id: "person",
        header: () => t("people.colPerson"),
        cell: ({ row }) => {
          const person = row.original;
          return (
            <div className="cell-cut">
              <PersonLink
                person={person}
                viewer={{ me, settings }}
                avatarSize={32}
                className="b"
                rowLink
              />
            </div>
          );
        },
      }),
      columnHelper.display({
        id: "login",
        header: () => t("people.colLogin"),
        cell: ({ row }) => (
          <div className="cell-cut">
            <span className="mono cut" title={row.original.login}>
              {row.original.login}
            </span>
          </div>
        ),
      }),
      columnHelper.display({
        id: "kind",
        header: () => t("people.colType"),
        cell: ({ row }) => <span>{t(getPersonKindLabelKey(row.original.kind))}</span>,
      }),
      ...(showOwnerColumn
        ? [
            columnHelper.display({
              id: "owner",
              header: () => t("people.colOwner"),
              cell: ({ row }) => {
                const owner = row.original.owner;
                if (!owner) {
                  return <span className="mu">{"\u2014"}</span>;
                }
                return (
                  <div className="cell-cut">
                    <PersonLink person={owner} viewer={{ me, settings }} variant="inline" />
                  </div>
                );
              },
            }),
          ]
        : []),
      columnHelper.display({
        id: "department",
        header: () => t("people.colDepartment"),
        cell: ({ row }) => {
          const { team, title } = row.original;
          if (!team && !title) {
            return <span className="mu">{"\u2014"}</span>;
          }
          const combined = [team, title].filter(Boolean).join(" · ");
          return (
            <div className="cell-cut">
              <span className="cut" title={combined}>
                {combined}
              </span>
            </div>
          );
        },
      }),
    ];

    if (isAdmin) {
      base.push(
        columnHelper.display({
          id: "email",
          header: () => t("people.colEmail"),
          cell: ({ row }) => {
            const email = row.original.email;
            return email ? (
              <div className="cell-cut">
                <span className="mono cut" title={email}>
                  {email}
                </span>
              </div>
            ) : (
              <span className="mu">{"\u2014"}</span>
            );
          },
        }),
      );
    }

    base.push(
      columnHelper.display({
        id: "status",
        header: () => t("people.colStatus"),
        cell: ({ row }) => {
          const person = row.original;
          const badge = getPersonStatusBadge(person.status);
          if (!person.mergedInto) {
            return <StatusBadge label={t(badge.labelKey)} tone={badge.tone} shape={badge.shape} />;
          }
          return (
            <div className="row gap-ui-8">
              <StatusBadge label={t(badge.labelKey)} tone={badge.tone} shape={badge.shape} />
              <Tag>{t("people.mergedTag")}</Tag>
            </div>
          );
        },
      }),
    );

    return base;
  }, [isAdmin, me, settings, showOwnerColumn, t]);

  const table = useTable({
    features: peopleTableFeatures,
    columns,
    data: visiblePeople,
  });

  if (peopleQuery.error instanceof ApiError && peopleQuery.error.is("forbidden")) {
    return (
      <NoAccessState
        requiredAccess="authenticated"
        description={getErrorDisplay(peopleQuery.error, locale).description}
      />
    );
  }

  const groupTitleFor = (status: PersonStatus): string => {
    switch (status) {
      case "active":
        return t("people.groupActive");
      case "pending":
        return t("people.groupPending");
      case "disabled":
        return t("people.groupDisabled");
    }
  };

  const statusOptions = [
    { value: "all" as const, label: t("people.statusAll") },
    { value: "active" as const, label: t("people.statusActive") },
    { value: "pending" as const, label: t("people.statusPending") },
    { value: "disabled" as const, label: t("people.statusDisabled") },
  ];

  const kindOptions = [
    { value: "all" as const, label: t("people.kindAll") },
    { value: "employee" as const, label: t("people.kindEmployee") },
    { value: "guest" as const, label: t("people.kindGuest") },
    { value: "service" as const, label: t("people.kindService") },
    { value: "legacy" as const, label: t("people.kindLegacy") },
  ];

  const offboardedChecked = showOffboarded || statusFilter === "disabled";
  const handleOffboardedChange = (checked: boolean) => {
    onShowOffboardedChange(checked);
    if (!checked && statusFilter === "disabled") {
      onStatusChange("all");
    }
  };
  const activeFilterCount =
    (statusFilter !== "all" ? 1 : 0) +
    (kindFilter !== "all" ? 1 : 0) +
    (showOffboarded && statusFilter !== "disabled" ? 1 : 0) +
    (showMerged ? 1 : 0);
  const renderAllAsShort = (option: { label: string } | undefined, value: string) =>
    value === "all" ? t("common.all") : (option?.label ?? value);

  const coreRows = table.getCoreRowModel().rows;
  const colSpan = columns.length;

  return (
    <div className="stack">
      <PageHead
        title={t("people.title")}
        lead={t(getDirectoryLeadKey(settingsQuery.data))}
        summary={summary}
        actions={
          isAdmin ? (
            <Link to="/people/import" className="btn s">
              {t("peopleImport.title")}
            </Link>
          ) : undefined
        }
      />

      {peopleQuery.isError && peopleQuery.data ? (
        <LostConnectionBanner
          lastDataAt={peopleQuery.dataUpdatedAt}
          onRetry={() =>
            void (peopleQuery.isFetchNextPageError
              ? peopleQuery.fetchNextPage()
              : peopleQuery.refetch())
          }
        />
      ) : null}

      {isAdmin && duplicateSuggestions.length > 0 ? (
        <Panel>
          <PanelHeader
            title={
              <span className="row gap-ui-8">
                <span>{t("people.duplicates.title")}</span>
                <CountBadge count={duplicateSuggestions.length} tone="warn" />
              </span>
            }
            subtitle={t("people.duplicates.subtitle")}
          />
          <PanelBody>
            <div className="tbl-scroll">
              <table className="tbl">
                <thead>
                  <tr>
                    <th>{t("people.duplicates.colPeople")}</th>
                    <th>{t("people.duplicates.colReason")}</th>
                    <th className="act col-fit">{t("people.colActions")}</th>
                  </tr>
                </thead>
                <tbody>
                  {duplicateSuggestions.map((suggestion) => {
                    const { target, source, canOpenMerge } = pickMergePair(
                      suggestion,
                      me?.person.id,
                    );
                    const peoplePair = [suggestion.leftPerson, suggestion.rightPerson];
                    return (
                      <tr key={`${suggestion.leftPerson.id}-${suggestion.rightPerson.id}`}>
                        <td>
                          <div className="col gap-ui-8">
                            {peoplePair.map((person) => {
                              const badge = getPersonStatusBadge(person.status);
                              return (
                                <div key={person.id} className="row gap-ui-8 flex-wrap min-w-0">
                                  <PersonLink
                                    person={person}
                                    viewer={{ me, settings }}
                                    avatarSize={24}
                                    className="b"
                                  />
                                  <span className="sm mu mono">{person.login}</span>
                                  {person.email ? (
                                    <span className="sm mu mono">{person.email}</span>
                                  ) : null}
                                  <StatusBadge
                                    label={t(badge.labelKey)}
                                    tone={badge.tone}
                                    shape={badge.shape}
                                  />
                                </div>
                              );
                            })}
                          </div>
                        </td>
                        <td>
                          <div className="col gap-ui-4">
                            <div className="row gap-ui-4 flex-wrap">
                              {suggestion.reasons.map((reason) => (
                                <Tag
                                  key={reason}
                                  tone={reason === "shared_email" ? "warn" : "default"}
                                >
                                  {reason === "shared_email"
                                    ? t("people.duplicates.reasonSharedEmail")
                                    : t("people.duplicates.reasonSameFullName")}
                                </Tag>
                              ))}
                            </div>
                            {suggestion.matchedEmails.length > 0 ? (
                              <span className="sm mu mono">
                                {suggestion.matchedEmails.join(", ")}
                              </span>
                            ) : null}
                          </div>
                        </td>
                        <td className="act col-fit">
                          {canOpenMerge ? (
                            <SpaHrefLink
                              href={`/people/${target.id}?panel=merge&mergeWith=${source.id}`}
                              className="btn s"
                            >
                              {t("people.duplicates.mergeAction")}
                            </SpaHrefLink>
                          ) : (
                            <Button variant="secondary" size="sm" disabled>
                              {t("people.duplicates.mergeAction")}
                            </Button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </PanelBody>
        </Panel>
      ) : null}

      <Panel>
        <PanelHeader tools>
          <div className="fld c fld-filter tb-q">
            <SearchIcon size={16} />
            <input
              type="search"
              value={queryText}
              aria-label={t("people.searchAria")}
              placeholder={t("people.searchPlaceholder")}
              onChange={(e) => onQueryChange(e.target.value || undefined)}
            />
          </div>

          <FilterSelect
            id="people-status-filter"
            label={t("people.filterStatus")}
            value={statusFilter}
            options={statusOptions}
            active={statusFilter !== "all"}
            renderValue={renderAllAsShort}
            onValueChange={onStatusChange}
            className="tb-1"
          />

          <FilterSelect
            id="people-kind-filter"
            label={t("people.filterKind")}
            value={kindFilter}
            options={kindOptions}
            active={kindFilter !== "all"}
            renderValue={renderAllAsShort}
            onValueChange={onKindChange}
            className="tb-wide"
          />

          <span className="tb-wide" title={t("people.showOffboarded")}>
            <Checkbox
              id="people-show-offboarded"
              label={t("people.showOffboardedShort")}
              checked={offboardedChecked}
              onCheckedChange={handleOffboardedChange}
            />
          </span>

          <span className="tb-wide" title={t("people.showMerged")}>
            <Checkbox
              id="people-show-merged"
              label={t("people.showMergedShort")}
              checked={showMerged}
              onCheckedChange={onShowMergedChange}
            />
          </span>

          <FiltersButton
            label={t("common.filters")}
            activeCount={activeFilterCount}
            onClick={() => setFiltersOpen(true)}
          />

          {hasActiveFilters ? (
            <Button
              variant="tertiary"
              size="sm"
              className="tb-x"
              aria-label={t("common.resetFilters")}
              onClick={onResetFilters}
            >
              {t("common.reset")}
            </Button>
          ) : null}

          <FiltersDrawer
            open={filtersOpen}
            onOpenChange={setFiltersOpen}
            title={t("common.filters")}
            closeLabel={t("common.close")}
            applyLabel={t("common.showCount", {
              count: formatCountWithMore(visiblePeople.length, canLoadMore, t),
            })}
            resetLabel={t("common.resetFilters")}
            onReset={() => {
              onResetFilters();
              setFiltersOpen(false);
            }}
            canReset={hasActiveFilters}
          >
            <SelectField
              id="people-drawer-status-filter"
              label={t("people.filterStatus")}
              value={statusFilter}
              options={statusOptions}
              onValueChange={onStatusChange}
            />
            <SelectField
              id="people-drawer-kind-filter"
              label={t("people.filterKind")}
              value={kindFilter}
              options={kindOptions}
              onValueChange={onKindChange}
            />
            <Checkbox
              id="people-drawer-show-offboarded"
              label={t("people.showOffboarded")}
              checked={offboardedChecked}
              onCheckedChange={handleOffboardedChange}
            />
            <Checkbox
              id="people-drawer-show-merged"
              label={t("people.showMerged")}
              checked={showMerged}
              onCheckedChange={onShowMergedChange}
            />
          </FiltersDrawer>
        </PanelHeader>

        <PanelBody>
          {peopleQuery.isLoading ||
          (peopleQuery.isPlaceholderData && visiblePeople.length === 0) ? (
            <SkeletonRows rows={5} />
          ) : peopleQuery.isError && !peopleQuery.data ? (
            <BlockErrorState
              description={getErrorDisplay(peopleQuery.error, locale).description}
              onRetry={() => void peopleQuery.refetch()}
            />
          ) : visiblePeople.length === 0 ? (
            hasActiveFilters ? (
              <EmptyState
                art="search"
                title={t("people.searchEmptyTitle")}
                description={t("people.searchEmptyBody")}
                action={
                  <Button variant="secondary" size="sm" onClick={onResetFilters}>
                    {t("common.resetFilters")}
                  </Button>
                }
              />
            ) : (
              <EmptyState
                art="empty"
                title={t("people.emptyTitle")}
                description={t("people.emptyBody")}
              />
            )
          ) : (
            <div className="tbl-scroll" ref={tableScrollRef}>
              <table className="tbl people-directory-table">
                <thead>
                  {table.getHeaderGroups().map((headerGroup) => (
                    <tr key={headerGroup.id}>
                      {headerGroup.headers.map((header) => (
                        <th key={header.id} className={peopleColumnClass(header.column.id)}>
                          {header.isPlaceholder ? null : <table.FlexRender header={header} />}
                        </th>
                      ))}
                    </tr>
                  ))}
                </thead>
                <tbody>
                  {coreRows.map((row, idx) => {
                    const prevRow = idx > 0 ? coreRows[idx - 1] : undefined;
                    const startsNewGroup =
                      showGroupHeaders &&
                      (prevRow === undefined || prevRow.original.status !== row.original.status);
                    const status = row.original.status;

                    return (
                      <Fragment key={row.id}>
                        {startsNewGroup ? (
                          <tr className="grp-row">
                            <td colSpan={colSpan}>
                              <GroupHeader
                                title={groupTitleFor(status)}
                                count={statusCounts[status]}
                                first={idx === 0}
                              />
                            </td>
                          </tr>
                        ) : null}
                        <tr>
                          {row.getAllCells().map((cell) => {
                            const colId = cell.column.id;
                            const label =
                              colId === "login"
                                ? t("people.colLogin")
                                : colId === "kind"
                                  ? t("people.colType")
                                  : colId === "owner"
                                    ? t("people.colOwner")
                                    : colId === "department"
                                      ? t("people.colDepartment")
                                      : colId === "email"
                                        ? t("people.colEmail")
                                        : colId === "status"
                                          ? t("people.colStatus")
                                          : undefined;
                            return (
                              <td
                                key={cell.id}
                                className={peopleColumnClass(colId)}
                                data-label={label}
                              >
                                <table.FlexRender cell={cell} />
                              </td>
                            );
                          })}
                        </tr>
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </PanelBody>

        {visiblePeople.length > 0 || canLoadMore ? (
          <PanelFooter
            count={t("people.footerCount", {
              count: formatCountWithMore(visiblePeople.length, canLoadMore, t),
            })}
            note={
              peopleQuery.isFetchNextPageError ? (
                <span className="err-tx">
                  {getErrorDisplay(peopleQuery.error, locale).description}
                </span>
              ) : (
                t("people.footerNote")
              )
            }
            actions={
              canLoadMore ? (
                <ShowMoreButton
                  hasMore={canLoadMore}
                  isFetchingNextPage={peopleQuery.isFetchingNextPage}
                  isFetchNextPageError={peopleQuery.isFetchNextPageError}
                  onLoadMore={() => void peopleQuery.fetchNextPage()}
                />
              ) : undefined
            }
          />
        ) : null}
      </Panel>
    </div>
  );
}
