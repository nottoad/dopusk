import type { AdminUser } from "@dopusk/contract";
import { formatDateTime, selectPlural } from "@dopusk/i18n";
import {
  Avatar,
  Button,
  EmptyState,
  FilterSelect,
  FiltersButton,
  FiltersDrawer,
  GroupHeader,
  MoreHorizontalIcon,
  PageHead,
  Panel,
  PanelBody,
  PanelFooter,
  PanelHeader,
  PopoverMenu,
  type PopoverMenuItem,
  SearchIcon,
  SelectField,
  SkeletonRows,
  StatusBadge,
  Tag,
} from "@dopusk/ui";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { createColumnHelper, tableFeatures, useTable } from "@tanstack/react-table";
import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import { ApiError, getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import { adminUsersQueryOptions, meQueryOptions } from "../../services";
import { PersonLink } from "../links";
import { ActionHint } from "../lists/ActionHint";
import { formatCountWithMore, ShowMoreButton } from "../lists/ShowMoreButton";
import { TableMeta } from "../lists/TableMeta";
import { useInfiniteList } from "../lists/useInfiniteList";
import { BlockErrorState, LostConnectionBanner, NoAccessState } from "../shell/StateScreens";
import { type AdminRoleChange, ProtectedAccountsNote } from "./ProtectedAccountsNote";
import {
  BanUserDialog,
  GrantAdminDialog,
  RevokeAdminDialog,
  UnbanUserDialog,
} from "./UserRoleDialogs";
import { UserSessionsPanel } from "./UserSessionsPanel";

export type UsersFilterPill = "all" | "admin" | "blocked";

export interface UsersRolesViewProps {
  queryText?: string;
  roleFilter?: "admin" | "user";
  blockedOnly?: boolean;
  sessionsUserId?: string;
  onQueryChange?: (nextQuery: string | undefined) => void;
  onFilterChange?: (next: { role?: "admin" | "user"; blocked?: boolean }) => void;
  onResetFilters?: () => void;
  onSessionsChange?: (userId: string | undefined) => void;
}

const usersTableFeatures = tableFeatures({});
const columnHelper = createColumnHelper<typeof usersTableFeatures, AdminUser>();
const GROUP_THRESHOLD = 7;

function avatarKindForUser(user: AdminUser) {
  if (!user.person) return "external" as const;
  if (user.person.kind === "service") return "service" as const;
  if (user.person.kind === "guest") return "external" as const;
  return "person" as const;
}

export function UsersRolesView({
  queryText = "",
  roleFilter,
  blockedOnly = false,
  sessionsUserId,
  onQueryChange,
  onFilterChange,
  onResetFilters,
  onSessionsChange,
}: UsersRolesViewProps) {
  const { t, locale } = useI18n();
  const navigate = useNavigate();

  const meQuery = useQuery(meQueryOptions());
  const me = meQuery.data;
  const isAdmin = me?.role === "admin";

  const normalizedQuery = queryText.trim();
  const getUsersItemKey = useCallback((user: AdminUser) => user.id, []);
  const {
    query: usersQuery,
    items: loadedUsers,
    canLoadMore,
  } = useInfiniteList({
    getOptions: (cursor) =>
      adminUsersQueryOptions({
        q: normalizedQuery || undefined,
        role: roleFilter,
        cursor,
      }),
    getItemKey: getUsersItemKey,
    enabled: isAdmin,
    loadAll: blockedOnly,
  });

  const summaryUsers = useInfiniteList({
    getOptions: (cursor) => adminUsersQueryOptions({ cursor }),
    getItemKey: getUsersItemKey,
    enabled: isAdmin && Boolean(normalizedQuery || roleFilter),
  });

  const [filtersOpen, setFiltersOpen] = useState(false);
  const [grantTarget, setGrantTarget] = useState<AdminUser | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<AdminUser | null>(null);
  const [roleChange, setRoleChange] = useState<AdminRoleChange | null>(null);
  const [banTarget, setBanTarget] = useState<AdminUser | null>(null);
  const [unbanTarget, setUnbanTarget] = useState<AdminUser | null>(null);

  const hasActiveFilter = Boolean(normalizedQuery || roleFilter || blockedOnly);

  const sortedUsers = useMemo(() => {
    const filtered = blockedOnly ? loadedUsers.filter((u) => u.banned) : loadedUsers;
    return [...filtered].sort((a, b) => {
      if (a.role === b.role) return 0;
      return a.role === "admin" ? -1 : 1;
    });
  }, [loadedUsers, blockedOnly]);

  const adminsCount = useMemo(
    () => sortedUsers.filter((user) => user.role === "admin").length,
    [sortedUsers],
  );

  const regularCount = sortedUsers.length - adminsCount;

  const isOnlyOneAdmin =
    me?.adminCount !== undefined
      ? me.adminCount <= 1
      : !hasActiveFilter && !canLoadMore && adminsCount <= 1 && adminsCount > 0;

  const isOwnUser = (user: AdminUser): boolean =>
    Boolean(me && user.person && user.person.id === me.person.id);

  const activePill: UsersFilterPill = blockedOnly
    ? "blocked"
    : roleFilter === "admin"
      ? "admin"
      : "all";

  const filterOptions: { value: UsersFilterPill; label: string }[] = [
    { value: "all", label: t("users.filter.all") },
    { value: "admin", label: t("users.filter.admins") },
    { value: "blocked", label: t("users.filter.blocked") },
  ];

  const handlePillChange = (nextPill: UsersFilterPill) => {
    if (nextPill === "all") {
      onFilterChange?.({ role: undefined, blocked: undefined });
    } else if (nextPill === "admin") {
      onFilterChange?.({ role: "admin", blocked: undefined });
    } else {
      onFilterChange?.({ role: undefined, blocked: true });
    }
  };

  const [cachedSessionsUser, setCachedSessionsUser] = useState<AdminUser | undefined>(undefined);

  const matchedSessionsUser = useMemo(
    () => (sessionsUserId ? loadedUsers.find((u) => u.id === sessionsUserId) : undefined),
    [loadedUsers, sessionsUserId],
  );

  useEffect(() => {
    if (!sessionsUserId) {
      setCachedSessionsUser(undefined);
    } else if (matchedSessionsUser) {
      setCachedSessionsUser(matchedSessionsUser);
    }
  }, [sessionsUserId, matchedSessionsUser]);

  const sessionsUser =
    matchedSessionsUser ??
    (cachedSessionsUser?.id === sessionsUserId ? cachedSessionsUser : undefined);

  const columns = [
    columnHelper.display({
      id: "user",
      header: () => t("users.colUser"),
      cell: ({ row }) => {
        const user = row.original;
        return (
          <div className="cell-cut">
            <div className="row gap-ui-12 min-w-0">
              <Avatar
                seed={user.person?.login ?? user.id}
                kind={avatarKindForUser(user)}
                size={32}
              />
              <div className="col flex-1 min-w-0">
                <button
                  type="button"
                  className="b cut row-link"
                  title={user.name}
                  onClick={() => onSessionsChange?.(user.id)}
                >
                  {user.name}
                </button>
                <span className="sm mu cut" title={user.email}>
                  {user.email}
                </span>
              </div>
            </div>
          </div>
        );
      },
    }),
    columnHelper.display({
      id: "person",
      header: () => t("users.colPerson"),
      cell: ({ row }) => {
        const person = row.original.person;
        if (!person) {
          return <span className="sm mu">{t("users.notLinked")}</span>;
        }
        return (
          <div className="cell-cut">
            <PersonLink person={person} viewer={{ me }} showLogin className="justify-self-start" />
          </div>
        );
      },
    }),
    columnHelper.display({
      id: "role",
      header: () => t("users.colRole"),
      cell: ({ row }) => {
        const user = row.original;
        const own = isOwnUser(user);
        const lastAdmin = user.role === "admin" && isOnlyOneAdmin;
        return (
          <div className="row gap-ui-4 items-center">
            {user.role === "admin" ? (
              <Tag>{t("users.role.admin")}</Tag>
            ) : (
              <span>{t("users.role.user")}</span>
            )}
            {own ? (
              <ActionHint text={t("reason.auth.own_role")} />
            ) : lastAdmin ? (
              <ActionHint text={t("reason.auth.last_admin")} />
            ) : null}
          </div>
        );
      },
    }),
    columnHelper.display({
      id: "status",
      header: () => t("users.colStatus"),
      cell: ({ row }) => {
        const user = row.original;
        if (user.banned) {
          return (
            <div className="cell-cut">
              <div className="col gap-ui-4 items-start min-w-0">
                <StatusBadge label={t("users.status.blocked")} tone="err" shape="cross" />
                {user.banReason ? (
                  <span className="sm mu cut" title={user.banReason}>
                    {user.banReason}
                  </span>
                ) : null}
              </div>
            </div>
          );
        }
        return <StatusBadge label={t("status.active")} tone="default" shape="check" />;
      },
    }),
    columnHelper.display({
      id: "lastSignIn",
      header: () => t("users.colLastSignIn"),
      cell: ({ row }) => {
        const lastSignInAt = row.original.lastSignInAt;
        if (!lastSignInAt) {
          return <span className="sm mu">{t("users.neverSignedIn")}</span>;
        }
        return <span className="mono">{formatDateTime(lastSignInAt, locale)}</span>;
      },
    }),
    columnHelper.display({
      id: "actions",
      header: () => t("users.colActions"),
      cell: ({ row }) => {
        const user = row.original;
        const own = isOwnUser(user);
        const lastAdmin = user.role === "admin" && isOnlyOneAdmin;

        const menuItems: PopoverMenuItem[] = [
          {
            id: "sessions",
            label: t("users.action.sessions"),
            onSelect: () => onSessionsChange?.(user.id),
          },
        ];

        if (!own) {
          if (user.role === "user") {
            menuItems.push({
              id: "grant-admin",
              label: t("users.action.makeAdmin"),
              onSelect: () => setGrantTarget(user),
            });
          } else {
            menuItems.push({
              id: "revoke-admin",
              label: t("users.action.removeRole"),
              disabled: lastAdmin,
              description: lastAdmin ? t("reason.auth.last_admin") : undefined,
              onSelect: () => setRevokeTarget(user),
            });
          }

          if (user.banned) {
            menuItems.push({
              id: "unblock",
              label: t("users.action.unblock"),
              onSelect: () => setUnbanTarget(user),
            });
          } else {
            menuItems.push({
              id: "block",
              label: t("users.action.block"),
              danger: true,
              disabled: lastAdmin,
              description: lastAdmin ? t("reason.auth.last_admin") : undefined,
              onSelect: () => setBanTarget(user),
            });
          }
        }

        menuItems.push({
          id: "history",
          label: t("users.action.history"),
          onSelect: () => {
            void navigate({
              to: "/audit" as "/",
              search: { actor: user.person?.login ?? user.email } as never,
            });
          },
        });

        return (
          <span>
            {user.banned && !own ? (
              <Button variant="secondary" size="sm" onClick={() => setUnbanTarget(user)}>
                {t("users.action.unblock")}
              </Button>
            ) : (
              <Button variant="secondary" size="sm" onClick={() => onSessionsChange?.(user.id)}>
                {t("users.action.sessions")}
              </Button>
            )}
            <PopoverMenu
              trigger={<MoreHorizontalIcon />}
              triggerClassName="btn t i"
              triggerLabel={`${t("common.moreActions")}: ${user.name}`}
              items={menuItems}
            />
          </span>
        );
      },
    }),
  ];

  const table = useTable({
    features: usersTableFeatures,
    columns,
    data: sortedUsers,
  });

  if (me && !isAdmin) {
    return <NoAccessState requiredAccess="admin" />;
  }

  if (usersQuery.error instanceof ApiError && usersQuery.error.is("forbidden")) {
    return (
      <NoAccessState
        requiredAccess="admin"
        description={getErrorDisplay(usersQuery.error, locale).description}
      />
    );
  }

  const allTableRows = table.getCoreRowModel().rows;
  const showGroups = sortedUsers.length >= GROUP_THRESHOLD && adminsCount > 0 && regularCount > 0;
  const adminRows = showGroups ? allTableRows.filter((row) => row.original.role === "admin") : [];
  const regularRows = showGroups ? allTableRows.filter((row) => row.original.role === "user") : [];

  const userColumnMeta: Record<string, { label?: string; priorityClass?: string }> = {
    person: { label: t("users.colPerson"), priorityClass: "col-p-low" },
    role: { label: t("users.colRole"), priorityClass: "col-p-med" },
    status: { label: t("users.colStatus") },
    lastSignIn: { label: t("users.colLastSignIn"), priorityClass: "col-p-low" },
  };

  const renderTableRow = (row: (typeof allTableRows)[number]) => (
    <tr key={row.id}>
      {row.getAllCells().map((cell) => {
        const meta = userColumnMeta[cell.column.id];
        const cls =
          cell.column.id === "actions"
            ? "act col-fit"
            : meta?.priorityClass
              ? meta.priorityClass
              : undefined;
        return (
          <td
            key={cell.id}
            className={cell.column.id === "user" ? "col-main" : cls}
            data-label={meta?.label}
          >
            <table.FlexRender cell={cell} />
            {cell.column.id === "user" ? (
              <TableMeta
                low={[
                  row.original.lastSignInAt
                    ? t("common.signedInDate", {
                        date: formatDateTime(row.original.lastSignInAt, locale),
                      })
                    : t("users.neverSignedIn"),
                  ...(!row.original.person ? [t("users.notLinked")] : []),
                ]}
                med={[
                  <span key="role">
                    {t(row.original.role === "admin" ? "users.role.admin" : "users.role.user")}{" "}
                    {isOwnUser(row.original) ? (
                      <ActionHint text={t("reason.auth.own_role")} />
                    ) : row.original.role === "admin" && isOnlyOneAdmin ? (
                      <ActionHint text={t("reason.auth.last_admin")} />
                    ) : null}
                  </span>,
                ]}
              />
            ) : null}
          </td>
        );
      })}
    </tr>
  );

  const summaryLabel = t("users.summary.aria");
  const userCount = summaryUsers.items.length;
  const summaryAdmins = summaryUsers.items.filter((user) => user.role === "admin").length;
  const summaryRegular = userCount - summaryAdmins;
  const summaryUnit = selectPlural(userCount, locale, {
    one: t("users.summary.unitOne"),
    few: t("users.summary.unitFew"),
    many: t("users.summary.unitOther"),
    other: t("users.summary.unitOther"),
  });
  const summaryAdminsLabel = selectPlural(summaryAdmins, locale, {
    one: t("users.summary.adminsOne"),
    few: t("users.summary.adminsFew"),
    many: t("users.summary.adminsOther"),
    other: t("users.summary.adminsOther"),
  });
  const summaryRegularLabel = selectPlural(summaryRegular, locale, {
    one: t("users.summary.regularOne"),
    few: t("users.summary.regularFew"),
    many: t("users.summary.regularOther"),
    other: t("users.summary.regularOther"),
  });

  return (
    <div className="stack">
      <PageHead
        title={t("users.title")}
        lead={t("users.lead")}
        summary={
          meQuery.isLoading || summaryUsers.query.isLoading
            ? { state: "loading", label: summaryLabel }
            : !isAdmin || summaryUsers.query.isError || userCount === 0
              ? { state: "unavailable", label: summaryLabel }
              : {
                  state: "ready",
                  label: summaryLabel,
                  figure: formatCountWithMore(userCount, summaryUsers.canLoadMore, t),
                  unit: summaryUnit,
                  segments: summaryUsers.canLoadMore
                    ? undefined
                    : [
                        { tone: "ink", value: summaryAdmins, label: summaryAdminsLabel },
                        { tone: "neutral", value: summaryRegular, label: summaryRegularLabel },
                      ],
                }
        }
      />

      <ProtectedAccountsNote change={roleChange} />

      {usersQuery.isError && usersQuery.data ? (
        <LostConnectionBanner
          lastDataAt={usersQuery.dataUpdatedAt}
          onRetry={() =>
            void (usersQuery.isFetchNextPageError
              ? usersQuery.fetchNextPage()
              : usersQuery.refetch())
          }
        />
      ) : null}

      <Panel>
        <PanelHeader tools>
          <div className="fld c fld-filter tb-q">
            <SearchIcon size={16} />
            <input
              type="search"
              value={queryText}
              aria-label={t("users.searchAria")}
              placeholder={t("users.searchPlaceholder")}
              onChange={(event) => onQueryChange?.(event.target.value || undefined)}
            />
          </div>
          <FilterSelect<UsersFilterPill>
            id="users-filter"
            label={t("users.filterLabel")}
            value={activePill}
            active={activePill !== "all"}
            onValueChange={handlePillChange}
            options={filterOptions}
            className="tb-1"
          />
          <FiltersButton
            label={t("common.filters")}
            activeCount={activePill !== "all" ? 1 : 0}
            tiers={["mobile"]}
            onClick={() => setFiltersOpen(true)}
          />
          {hasActiveFilter ? (
            <Button
              variant="tertiary"
              size="sm"
              className="tb-x"
              aria-label={t("users.resetFilters")}
              onClick={() => onResetFilters?.()}
            >
              {t("common.reset")}
            </Button>
          ) : null}
          <span className="sp" />
          <FiltersDrawer
            open={filtersOpen}
            onOpenChange={setFiltersOpen}
            title={t("common.filters")}
            closeLabel={t("common.close")}
            applyLabel={t("common.showCount", {
              count: formatCountWithMore(sortedUsers.length, canLoadMore, t),
            })}
            resetLabel={t("users.resetFilters")}
            onReset={() => {
              onResetFilters?.();
              setFiltersOpen(false);
            }}
            canReset={hasActiveFilter}
          >
            <SelectField<UsersFilterPill>
              id="users-drawer-filter"
              label={t("users.filterLabel")}
              value={activePill}
              options={filterOptions}
              onValueChange={handlePillChange}
            />
          </FiltersDrawer>
        </PanelHeader>

        <PanelBody>
          {usersQuery.isLoading ? (
            <SkeletonRows rows={4} />
          ) : usersQuery.isError && !usersQuery.data ? (
            <BlockErrorState
              description={getErrorDisplay(usersQuery.error, locale).description}
              onRetry={() => void usersQuery.refetch()}
            />
          ) : blockedOnly &&
            canLoadMore &&
            !usersQuery.isFetchNextPageError &&
            sortedUsers.length === 0 ? (
            <p>{t("common.searchingMore")}</p>
          ) : sortedUsers.length === 0 ? (
            hasActiveFilter ? (
              <EmptyState
                art="search"
                title={t("kit.state.searchTitle")}
                description={t("users.emptySearchBody")}
                action={
                  <Button variant="secondary" size="sm" onClick={() => onResetFilters?.()}>
                    {t("users.resetFilters")}
                  </Button>
                }
              />
            ) : (
              <EmptyState
                art="empty"
                title={t("users.emptyTitle")}
                description={t("users.emptyBody")}
              />
            )
          ) : (
            <div className="tbl-scroll">
              <table className="tbl">
                <thead>
                  {table.getHeaderGroups().map((headerGroup) => (
                    <tr key={headerGroup.id}>
                      {headerGroup.headers.map((header) => (
                        <th
                          key={header.id}
                          className={
                            header.id === "actions"
                              ? "act col-fit"
                              : userColumnMeta[header.id]?.priorityClass
                          }
                        >
                          {header.isPlaceholder ? null : <table.FlexRender header={header} />}
                        </th>
                      ))}
                    </tr>
                  ))}
                </thead>
                <tbody>
                  {showGroups ? (
                    <Fragment>
                      <tr className="grp-row">
                        <td colSpan={columns.length}>
                          <GroupHeader
                            title={t("users.group.admins")}
                            count={adminRows.length}
                            first
                          />
                        </td>
                      </tr>
                      {adminRows.map(renderTableRow)}
                      <tr className="grp-row">
                        <td colSpan={columns.length}>
                          <GroupHeader title={t("users.group.users")} count={regularRows.length} />
                        </td>
                      </tr>
                      {regularRows.map(renderTableRow)}
                    </Fragment>
                  ) : (
                    allTableRows.map(renderTableRow)
                  )}
                </tbody>
              </table>
            </div>
          )}
        </PanelBody>

        {sortedUsers.length > 0 || canLoadMore ? (
          <PanelFooter
            count={t("users.footerCount", {
              count: formatCountWithMore(sortedUsers.length, canLoadMore, t),
            })}
            note={
              usersQuery.isFetchNextPageError ? (
                <span className="err-tx">
                  {getErrorDisplay(usersQuery.error, locale).description}
                </span>
              ) : blockedOnly && canLoadMore ? (
                t("common.searchingMore")
              ) : (
                t("users.footerNote")
              )
            }
            actions={
              canLoadMore ? (
                <ShowMoreButton
                  hasMore={canLoadMore}
                  isFetchingNextPage={usersQuery.isFetchingNextPage}
                  isFetchNextPageError={usersQuery.isFetchNextPageError}
                  onLoadMore={() => void usersQuery.fetchNextPage()}
                />
              ) : undefined
            }
          />
        ) : null}
      </Panel>

      <UserSessionsPanel
        userId={sessionsUserId}
        user={sessionsUser}
        onClose={() => onSessionsChange?.(undefined)}
      />

      <GrantAdminDialog
        user={grantTarget}
        onOpenChange={(open) => {
          if (!open) setGrantTarget(null);
        }}
        onChanged={(user) => setRoleChange({ kind: "granted", name: user.name })}
      />
      <RevokeAdminDialog
        user={revokeTarget}
        onOpenChange={(open) => {
          if (!open) setRevokeTarget(null);
        }}
        onChanged={(user) => setRoleChange({ kind: "revoked", name: user.name })}
      />
      <BanUserDialog
        user={banTarget}
        onOpenChange={(open) => {
          if (!open) setBanTarget(null);
        }}
      />
      <UnbanUserDialog
        user={unbanTarget}
        onOpenChange={(open) => {
          if (!open) setUnbanTarget(null);
        }}
      />
    </div>
  );
}
