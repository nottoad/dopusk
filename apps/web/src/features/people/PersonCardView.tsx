import type {
  ExternalAccount,
  MeResponse,
  PersonCard,
  PersonGrant,
  PersonHistoryEntry,
} from "@dopusk/contract";
import {
  formatDate,
  formatDateTime,
  formatUnitDays,
  formatUtcDate,
  selectPlural,
  type TranslationKey,
} from "@dopusk/i18n";
import { getReasonText } from "@dopusk/i18n/client";
import {
  Avatar,
  Banner,
  Button,
  EmptyState,
  MoreHorizontalIcon,
  PageHead,
  PageHeadSkeleton,
  Panel,
  PanelBody,
  PanelFooter,
  PanelHeader,
  PopoverMenu,
  type PopoverMenuItem,
  SkeletonRows,
  StatusBadge,
  SystemMark,
  type TabItem,
  Tabs,
  Tag,
  TermBar,
} from "@dopusk/ui";
import { useQueries, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { createColumnHelper, tableFeatures, useTable } from "@tanstack/react-table";
import { Fragment, useMemo, useState, useSyncExternalStore } from "react";
import { ApiError, getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import { SpaHrefLink } from "../../lib/SpaHrefLink";
import { useApplyWait } from "../../lib/useApplyWait";
import {
  canRequestForOthers,
  catalogDetailQueryOptions,
  effectiveSettingsQueryOptions,
  meQueryOptions,
  personDetailQueryOptions,
} from "../../services";
import { PersonBundleGrantsPanel } from "../bundles/PersonBundleGrantsPanel";
import { type EntityLinkViewer, linkInText, PersonLink, SystemLink } from "../links";
import { ChangeGrantLevelDialog, hasAlternateLevel } from "../my-access/ChangeGrantLevelDialog";
import {
  hasInFlightPersonOperations,
  isLastAdminTarget,
  OffboardingNowBannerPanel,
  OffboardingProgressView,
  OffboardingSidebarPanel,
  OffboardPersonDialog,
  summarizeOffboarding,
} from "../offboarding";
import { accessLevelLabel } from "../request-form/accessLevel";
import {
  ChangeServiceIdentityOwnerDialog,
  RetireServiceIdentityDialog,
  ServiceCredentialsPanel,
} from "../service-identities";
import { PersonSignInMethodsPanel } from "../sessions/PersonSignInMethodsPanel";
import {
  BlockErrorState,
  LostConnectionBanner,
  NoAccessState,
  NotFoundState,
} from "../shell/StateScreens";
import {
  EditPersonDialog,
  MergePersonPanel,
  OffboardingPlanBanner,
  PersonAdminActions,
  ReactivatePersonDialog,
  RevokeGrantDialog,
} from "./admin";
import { LinkAccountDialog, UnlinkAccountDialog } from "./admin/ManualAccountDialogs";
import {
  calcTermProgress,
  getAccessFooterNoteKey,
  getAccessHiddenTitleKey,
  getFirstName,
  getGrantOriginLabelKey,
  getGrantStatusBadge,
  getPersonKindLabelKey,
  getPersonStatusBadge,
  mapPersonAvatarKind,
} from "./peopleHelpers";
import { SshCertificatesPanel } from "./SshCertificatesPanel";
import { VpnDevicesPanel } from "./VpnDevicesPanel";

const COMPACT_MEDIA_QUERY = "(max-width: 760px)";

function subscribeCompactViewport(callback: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return () => {};
  }
  const mql = window.matchMedia(COMPACT_MEDIA_QUERY);
  mql.addEventListener("change", callback);
  return () => mql.removeEventListener("change", callback);
}

function getCompactViewportSnapshot(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia(COMPACT_MEDIA_QUERY).matches;
}

function getCompactViewportServerSnapshot(): boolean {
  return false;
}

function useIsCompactViewport(): boolean {
  return useSyncExternalStore(
    subscribeCompactViewport,
    getCompactViewportSnapshot,
    getCompactViewportServerSnapshot,
  );
}

function getGrantBundleOriginLabels(
  grant: PersonGrant,
  t: ReturnType<typeof useI18n>["t"],
): string[] {
  const labels: string[] = [];
  for (const source of grant.sources) {
    if (source.kind === "bundle" && source.bundle) {
      labels.push(t("people.bundles.originVia", { name: source.bundle.name }));
    }
  }
  if (labels.length > 0 && grant.sources.some((source) => source.kind === "direct")) {
    labels.push(t("people.bundles.originDirect"));
  }
  return labels;
}

export type PersonTab = "access" | "history" | "owns" | "accounts" | "sign-in" | "offboarding";

export interface PersonCardViewProps {
  personId: number;
  tab: PersonTab;
  onTabChange: (nextTab: PersonTab) => void;
  mergeOpen?: boolean;
  initialMergeSourceId?: number;
  onMergeOpenChange?: (open: boolean) => void;
}

type OwnedResource = PersonCard["owns"][number];

const grantsFeatures = tableFeatures({});
const grantColumnHelper = createColumnHelper<typeof grantsFeatures, PersonGrant>();

const ownsFeatures = tableFeatures({});
const ownsColumnHelper = createColumnHelper<typeof ownsFeatures, OwnedResource>();

const accountsFeatures = tableFeatures({});
const accountsColumnHelper = createColumnHelper<typeof accountsFeatures, ExternalAccount>();

function getHistoryKindLabelKey(kind: PersonHistoryEntry["kind"]): TranslationKey {
  switch (kind) {
    case "request":
      return "people.historyKind.request";
    case "grant":
      return "people.historyKind.grant";
    case "extension":
      return "people.historyKind.extension";
    case "revocation":
      return "people.historyKind.revocation";
  }
}

function ApprovedBy({
  people,
  viewer,
}: {
  people: Readonly<PersonGrant["approvedBy"]>;
  viewer: EntityLinkViewer;
}) {
  const { t } = useI18n();
  const names = people.map((person, index) => (
    <Fragment key={person.id}>
      {index > 0 ? ", " : null}
      <PersonLink person={person} viewer={viewer} variant="inline" />
    </Fragment>
  ));
  return linkInText(t("people.approvedBy"), "names", names);
}

function ActivityFeed({
  entries,
  limit,
  viewer,
}: {
  entries: readonly PersonHistoryEntry[];
  limit?: number;
  viewer: EntityLinkViewer;
}) {
  const { t, locale } = useI18n();

  const sorted = useMemo(() => {
    const copy = [...entries].sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime());
    return limit !== undefined ? copy.slice(0, limit) : copy;
  }, [entries, limit]);

  return (
    <div>
      {sorted.map((entry, idx) => {
        const isFirst = idx === 0;
        const isLast = idx === sorted.length - 1;
        const isErrorMarker =
          entry.status === "failed" ||
          entry.status === "rejected" ||
          entry.revokeReason === "offboarding";
        const isHumanMarker = Boolean(entry.actor) && !isErrorMarker;
        const timeText = formatDateTime(entry.at, locale);
        const revokeReasonText = entry.revokeReason
          ? getReasonText(locale, "revoke", entry.revokeReason)
          : null;

        const markerClass = isErrorMarker
          ? "w-2 h-2 rounded-xs border border-err bg-err shrink-0"
          : isHumanMarker
            ? "w-2 h-2 rounded-xs border border-ink bg-ink shrink-0"
            : "w-2 h-2 rounded-xs border border-field bg-card shrink-0";

        return (
          <div key={entry.id} className="flex items-stretch gap-3 px-ui-16">
            <div className="d-only shrink-0 w-44 py-3 sm mu mono">{timeText}</div>
            <div className="w-4 flex flex-col items-center shrink-0" aria-hidden="true">
              <div className={isFirst ? "w-px h-4 bg-transparent" : "w-px h-4 bg-line"} />
              <span className={markerClass} />
              <div className={isLast ? "w-px flex-1 bg-transparent" : "w-px flex-1 bg-line"} />
            </div>
            <div className="flex-1 min-w-0 py-3 flex flex-col gap-1">
              <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                <span className="b">{t(getHistoryKindLabelKey(entry.kind))}</span>
                {entry.entitlement ? (
                  <SpaHrefLink
                    href={`/catalog/${entry.entitlement.id}`}
                    className="cut"
                    title={entry.entitlement.name}
                  >
                    {entry.entitlement.name}
                  </SpaHrefLink>
                ) : null}
                {revokeReasonText ? <span className="sm mu">{revokeReasonText}</span> : null}
              </div>
              <div className="sm mu flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className="m-flex mono">{timeText}</span>
                {entry.actor ? (
                  <PersonLink person={entry.actor} viewer={viewer} variant="inline" />
                ) : (
                  <span>{t("people.historyAuto")}</span>
                )}
                {entry.approvedBy && entry.approvedBy.length > 0 ? (
                  <span>
                    · <ApprovedBy people={entry.approvedBy} viewer={viewer} />
                  </span>
                ) : null}
                {entry.requestId !== undefined ? (
                  <SpaHrefLink href={`/requests/${entry.requestId}`} className="nom">
                    {t("people.historyRequestLink")}
                    <span className="mono">{String(entry.requestId).padStart(4, "0")}</span>
                  </SpaHrefLink>
                ) : null}
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

function GrantsTable({
  grants,
  me,
  onRevokeGrant,
  onChangeLevel,
  viewer,
  readOnly = false,
}: {
  grants: readonly PersonGrant[];
  me: MeResponse | undefined;
  onRevokeGrant: (grant: PersonGrant) => void;
  onChangeLevel: (grant: PersonGrant) => void;
  viewer: EntityLinkViewer;
  readOnly?: boolean;
}) {
  const { t, locale } = useI18n();
  const isAdmin = me?.role === "admin";
  const manageable = grants.filter(
    (grant) =>
      grant.status === "active" &&
      !grant.bundleManaged &&
      (isAdmin || me?.owns.includes(grant.entitlement.id)),
  );
  const changeable = useQueries({
    queries: manageable.map((grant) => catalogDetailQueryOptions(grant.entitlement.id)),
    combine: (details) =>
      manageable.flatMap((grant, index) =>
        hasAlternateLevel(details[index]?.data, grant.level) ? [grant.id] : [],
      ),
  });

  const columns = useMemo(
    () => [
      grantColumnHelper.display({
        id: "access",
        header: () => t("people.colAccess"),
        cell: ({ row }) => {
          const grant = row.original;
          const sys = grant.entitlement.system;
          const levelLabel =
            grant.level === undefined
              ? undefined
              : t("common.accessLevelValue", { level: accessLevelLabel(grant.level, t) });
          const subtitle = [sys.name, grant.entitlement.code, levelLabel]
            .filter(Boolean)
            .join(" · ");
          return (
            <div className="row gap-ui-12 min-w-0">
              <SystemMark
                name={sys.name}
                code={sys.code}
                mark={sys.mark}
                iconAt={sys.iconAt}
                size={32}
              />
              <div className="col flex-1 min-w-0">
                <div className="cell-cut">
                  <SpaHrefLink
                    href={`/catalog/${grant.entitlement.id}`}
                    className="b cut"
                    title={grant.entitlement.name}
                  >
                    {grant.entitlement.name}
                  </SpaHrefLink>
                </div>
                <div className="cell-cut">
                  <span className="sm mu cut" title={subtitle}>
                    {sys.name}
                    {"\u00a0· "}
                    <span className="mono">{grant.entitlement.code}</span>
                    {levelLabel ? ` · ${levelLabel}` : null}
                  </span>
                </div>
                <span className="tbl-meta tbl-meta-low tbl-meta-med">
                  {[
                    t(getGrantOriginLabelKey(grant.origin)),
                    ...getGrantBundleOriginLabels(grant, t),
                  ].join(" · ")}
                </span>
              </div>
            </div>
          );
        },
      }),
      grantColumnHelper.display({
        id: "expires",
        header: () => t("people.colExpires"),
        cell: ({ row }) => {
          const grant = row.original;
          if (!grant.expiresAt) {
            return <span>{t("common.noExpiry")}</span>;
          }
          const progress = calcTermProgress(grant.validFrom, grant.expiresAt);
          const dateLabel = formatUtcDate(grant.expiresAt, locale);
          if (progress.isExpired) {
            return (
              <div className="term">
                <span className="mono">{dateLabel}</span>
                <span className="st err sm">{t("people.expiredLabel")}</span>
              </div>
            );
          }
          const remainingLabel = `${formatUnitDays(progress.daysLeft, locale)} ${t(
            "people.termRemainingDays",
            { days: formatUnitDays(progress.totalDays, locale) },
          )}`;
          return (
            <TermBar
              dateLabel={dateLabel}
              remainingLabel={remainingLabel}
              ratio={progress.ratio}
              tone={progress.tone}
            />
          );
        },
      }),
      grantColumnHelper.display({
        id: "origin",
        header: () => t("people.colOrigin"),
        cell: ({ row }) => {
          const grant = row.original;
          return (
            <div className="col gap-ui-4">
              <div>
                {grant.origin === "import" ? (
                  <Tag>{t(getGrantOriginLabelKey(grant.origin))}</Tag>
                ) : (
                  <span>{t(getGrantOriginLabelKey(grant.origin))}</span>
                )}
              </div>
              {grant.approvedBy.length > 0 ? (
                <span className="sm mu">
                  <ApprovedBy people={grant.approvedBy} viewer={viewer} />
                </span>
              ) : null}
              {getGrantBundleOriginLabels(grant, t).map((label) => (
                <span key={label} className="sm mu">
                  {label}
                </span>
              ))}
            </div>
          );
        },
      }),
      grantColumnHelper.display({
        id: "status",
        header: () => t("people.colStatus"),
        cell: ({ row }) => {
          const { status, lastRevokeError } = row.original;
          if (status === "revoking" && lastRevokeError) {
            return (
              <StatusBadge
                label={t("status.notRevokedLabel")}
                reason={getReasonText(locale, "connector", lastRevokeError)}
                tone="err"
                shape="cross"
              />
            );
          }
          const badge = getGrantStatusBadge(status);
          return <StatusBadge label={t(badge.labelKey)} tone={badge.tone} shape={badge.shape} />;
        },
      }),
      ...(!readOnly && (isAdmin || changeable.length > 0)
        ? [
            grantColumnHelper.display({
              id: "actions",
              header: () => t("people.colActions"),
              cell: ({ row }) => {
                const grant = row.original;
                if (grant.status !== "active") {
                  return null;
                }
                const items: PopoverMenuItem[] = [];
                if (!grant.bundleManaged && changeable.includes(grant.id)) {
                  items.push({
                    id: "change-level",
                    label: t("myAccess.level.action"),
                    onSelect: () => onChangeLevel(grant),
                  });
                }
                if (
                  isAdmin &&
                  (!grant.bundleManaged || grant.sources.some((source) => source.kind === "direct"))
                ) {
                  items.push({
                    id: "revoke",
                    label: t("common.revoke"),
                    danger: true,
                    onSelect: () => onRevokeGrant(grant),
                  });
                }
                if (!items.length) return null;
                return (
                  <span>
                    <PopoverMenu
                      triggerVariant="icon"
                      trigger={<MoreHorizontalIcon />}
                      triggerLabel={t("people.admin.grantMoreAria", {
                        resource: grant.entitlement.name,
                      })}
                      items={items}
                    />
                  </span>
                );
              },
            }),
          ]
        : []),
    ],
    [t, locale, isAdmin, readOnly, changeable, onChangeLevel, onRevokeGrant, viewer],
  );

  const table = useTable({
    features: grantsFeatures,
    columns,
    data: [...grants],
  });

  const getGrantHeaderClass = (columnId: string): string | undefined => {
    switch (columnId) {
      case "expires":
      case "status":
        return "col-fit";
      case "origin":
        return "col-p-low";
      case "actions":
        return "act col-fit";
      default:
        return undefined;
    }
  };

  const getGrantCellClass = (columnId: string): string | undefined => {
    switch (columnId) {
      case "access":
        return "col-main";
      case "expires":
      case "status":
        return "col-fit";
      case "origin":
        return "col-p-low";
      case "actions":
        return "act col-fit";
      default:
        return undefined;
    }
  };

  const getGrantDataLabel = (columnId: string): string | undefined => {
    switch (columnId) {
      case "expires":
        return t("people.colExpires");
      case "origin":
        return t("people.colOrigin");
      case "status":
        return t("people.colStatus");
      default:
        return undefined;
    }
  };

  return (
    <div className="tbl-scroll">
      <table className="tbl people-card-table people-card-grants">
        <thead>
          {table.getHeaderGroups().map((headerGroup) => (
            <tr key={headerGroup.id}>
              {headerGroup.headers.map((header) => (
                <th key={header.id} className={getGrantHeaderClass(header.column.id)}>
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
                  className={getGrantCellClass(cell.column.id)}
                  data-label={getGrantDataLabel(cell.column.id)}
                >
                  <table.FlexRender cell={cell} />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function OwnsTable({ items }: { items: readonly OwnedResource[] }) {
  const { t } = useI18n();

  const columns = useMemo(
    () => [
      ownsColumnHelper.display({
        id: "access",
        header: () => t("people.colAccess"),
        cell: ({ row }) => {
          const item = row.original;
          const subtitle = `${item.system.name} · ${item.code}`;
          return (
            <div className="row gap-ui-12 min-w-0">
              <SystemMark
                name={item.system.name}
                code={item.system.code}
                mark={item.system.mark}
                iconAt={item.system.iconAt}
                size={32}
              />
              <div className="col flex-1 min-w-0">
                <div className="cell-cut">
                  <SpaHrefLink href={`/catalog/${item.id}`} className="b cut" title={item.name}>
                    {item.name}
                  </SpaHrefLink>
                </div>
                <div className="cell-cut">
                  <span className="sm mu cut" title={subtitle}>
                    {item.system.name}
                    {"\u00a0· "}
                    <span className="mono">{item.code}</span>
                  </span>
                </div>
              </div>
            </div>
          );
        },
      }),
      ownsColumnHelper.display({
        id: "ownership",
        header: () => t("people.colOwnership"),
        cell: ({ row }) =>
          row.original.inherited ? (
            <Tag>{t("people.ownsInherited")}</Tag>
          ) : (
            <span>{t("people.ownsDirect")}</span>
          ),
      }),
    ],
    [t],
  );

  const table = useTable({
    features: ownsFeatures,
    columns,
    data: [...items],
  });

  return (
    <div className="tbl-scroll">
      <table className="tbl people-card-table people-card-owns">
        <thead>
          {table.getHeaderGroups().map((headerGroup) => (
            <tr key={headerGroup.id}>
              {headerGroup.headers.map((header) => (
                <th
                  key={header.id}
                  className={header.column.id === "ownership" ? "col-fit" : undefined}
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
              {row.getAllCells().map((cell) => (
                <td
                  key={cell.id}
                  className={cell.column.id === "access" ? "col-main" : "col-fit"}
                  data-label={cell.column.id === "ownership" ? t("people.colOwnership") : undefined}
                >
                  <table.FlexRender cell={cell} />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function PersonAccountsPanel({ card, me }: { card: PersonCard; me: EntityLinkViewer["me"] }) {
  const { t } = useI18n();
  const [linkOpen, setLinkOpen] = useState(false);
  const [unlinkAccount, setUnlinkAccount] = useState<ExternalAccount>();
  const { person, accounts } = card;
  const isOwnServiceIdentity = me !== undefined && person.owner?.id === me.person.id;
  const canLink =
    person.id !== me?.person.id &&
    !isOwnServiceIdentity &&
    person.status !== "disabled" &&
    !person.mergedInto;

  return (
    <Panel>
      <PanelHeader
        title={t("people.tab.accounts")}
        actions={
          canLink ? (
            <Button size="sm" onClick={() => setLinkOpen(true)}>
              {t("people.accounts.link")}
            </Button>
          ) : null
        }
      />
      <PanelBody>
        {accounts?.length ? (
          <AccountsTable
            accounts={accounts}
            me={me}
            canUnlink={!person.mergedInto && !isOwnServiceIdentity}
            onUnlink={setUnlinkAccount}
          />
        ) : (
          <EmptyState
            art="empty"
            title={t("people.accountsEmptyTitle")}
            description={t("people.accountsEmptyBody")}
          />
        )}
      </PanelBody>
      {linkOpen ? <LinkAccountDialog person={person} onClose={() => setLinkOpen(false)} /> : null}
      {unlinkAccount ? (
        <UnlinkAccountDialog
          person={person}
          account={unlinkAccount}
          onClose={() => setUnlinkAccount(undefined)}
        />
      ) : null}
    </Panel>
  );
}

function isAccountUnlinkable(
  account: ExternalAccount,
  viewerPersonId: number | undefined,
): boolean {
  if (account.identitySystem) return false;
  if (account.personId === viewerPersonId) return Boolean(account.canSelfUnlink);
  return Boolean(account.manualLink || account.missingInSnapshot);
}

function AccountsTable({
  accounts,
  me,
  canUnlink,
  onUnlink,
}: {
  accounts: readonly ExternalAccount[];
  me: EntityLinkViewer["me"];
  canUnlink: boolean;
  onUnlink: (account: ExternalAccount) => void;
}) {
  const { t } = useI18n();

  const hasUnlinkable = useMemo(
    () => canUnlink && accounts.some((account) => isAccountUnlinkable(account, me?.person.id)),
    [accounts, canUnlink, me?.person.id],
  );

  const columns = useMemo(
    () => [
      accountsColumnHelper.display({
        id: "system",
        header: () => t("people.colSystem"),
        cell: ({ row }) => {
          const account = row.original;
          const originShort = account.createdByDopusk
            ? t("people.accountOriginCreatedShort")
            : t("people.accountOriginLinkedShort");
          return (
            <div className="row gap-ui-12 min-w-0">
              <SystemMark
                name={account.system.name}
                code={account.system.code}
                mark={account.system.mark}
                iconAt={account.system.iconAt}
                size={32}
              />
              <div className="col flex-1 min-w-0">
                <div className="cell-cut">
                  <SystemLink system={account.system} viewer={{ me }} className="b" />
                </div>
                <div className="cell-cut">
                  <span
                    className="sm mu mono cut people-card-external-id"
                    title={account.externalId}
                  >
                    {account.externalId}
                  </span>
                </div>
                {account.directRoles && account.directRoles.length > 0 ? (
                  <div className="people-card-direct-roles">
                    <span className="sm mu">{t("people.accounts.directRolesLabel")}</span>
                    <ul className="people-card-direct-roles-list">
                      {account.directRoles.map((entry) => (
                        <li key={entry.role} className="people-card-direct-role-item">
                          <span className="mono whitespace-normal wrap-anywhere">{entry.role}</span>
                          {!entry.inCatalog ? (
                            <Tag tone="warn">{t("people.accounts.outsideCatalog")}</Tag>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
                <span className="tbl-meta tbl-meta-low tbl-meta-med">{originShort}</span>
              </div>
            </div>
          );
        },
      }),
      accountsColumnHelper.display({
        id: "login",
        header: () => t("people.colLogin"),
        cell: ({ row }) =>
          row.original.login ? (
            <div className="cell-cut">
              <span className="mono cut" title={row.original.login}>
                {row.original.login}
              </span>
            </div>
          ) : (
            <span className="mu">{"\u2014"}</span>
          ),
      }),
      accountsColumnHelper.display({
        id: "email",
        header: () => t("people.colEmail"),
        cell: ({ row }) =>
          row.original.email ? (
            <div className="cell-cut">
              <span className="mono cut" title={row.original.email}>
                {row.original.email}
              </span>
            </div>
          ) : (
            <span className="mu">{"\u2014"}</span>
          ),
      }),
      accountsColumnHelper.display({
        id: "origin",
        header: () => t("people.colAccountOrigin"),
        cell: ({ row }) => (
          <span
            title={
              row.original.createdByDopusk
                ? t("people.accountCreatedByDopusk")
                : t("people.accountExisting")
            }
          >
            <Tag>
              {row.original.createdByDopusk
                ? t("people.accountOriginCreatedShort")
                : t("people.accountOriginLinkedShort")}
            </Tag>
          </span>
        ),
      }),
      accountsColumnHelper.display({
        id: "status",
        header: () => t("people.colStatus"),
        cell: ({ row }) =>
          row.original.missingInSnapshot ? (
            <div className="row gap-ui-8 flex-wrap">
              {row.original.disabledAt ? (
                <StatusBadge label={t("people.accountDisabled")} tone="muted" shape="cross" />
              ) : null}
              <Tag tone="warn">{t("people.accountMissingInSnapshot")}</Tag>
            </div>
          ) : row.original.disabledAt ? (
            <StatusBadge label={t("people.accountDisabled")} tone="muted" shape="cross" />
          ) : (
            <StatusBadge label={t("status.active")} tone="default" shape="check" />
          ),
      }),
      ...(hasUnlinkable
        ? [
            accountsColumnHelper.display({
              id: "actions",
              header: () => null,
              cell: ({ row }) =>
                canUnlink && isAccountUnlinkable(row.original, me?.person.id) ? (
                  <span>
                    <Button size="sm" variant="tertiary" onClick={() => onUnlink(row.original)}>
                      {t("people.accounts.unlinkShort")}
                    </Button>
                  </span>
                ) : null,
            }),
          ]
        : []),
    ],
    [canUnlink, hasUnlinkable, me, onUnlink, t],
  );

  const table = useTable({
    features: accountsFeatures,
    columns,
    data: [...accounts],
  });

  const getAccountHeaderClass = (columnId: string): string | undefined => {
    switch (columnId) {
      case "email":
        return "col-p-low";
      case "origin":
        return "col-p-low col-fit";
      case "status":
        return "col-fit";
      case "actions":
        return "act col-fit";
      default:
        return undefined;
    }
  };

  const getAccountCellClass = (columnId: string): string | undefined => {
    switch (columnId) {
      case "system":
        return "col-main";
      case "email":
        return "col-p-low";
      case "origin":
        return "col-p-low col-fit";
      case "status":
        return "col-fit";
      case "actions":
        return "act col-fit";
      default:
        return undefined;
    }
  };

  const getAccountDataLabel = (columnId: string): string | undefined => {
    switch (columnId) {
      case "login":
        return t("people.colLogin");
      case "email":
        return t("people.colEmail");
      case "origin":
        return t("people.colAccountOrigin");
      case "status":
        return t("people.colStatus");
      default:
        return undefined;
    }
  };

  return (
    <div className="tbl-scroll">
      <table className="tbl people-card-table people-card-accounts">
        <thead>
          {table.getHeaderGroups().map((headerGroup) => (
            <tr key={headerGroup.id}>
              {headerGroup.headers.map((header) => (
                <th key={header.id} className={getAccountHeaderClass(header.column.id)}>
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
                  className={getAccountCellClass(cell.column.id)}
                  data-label={getAccountDataLabel(cell.column.id)}
                >
                  <table.FlexRender cell={cell} />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function PersonCardView({
  personId,
  tab,
  onTabChange,
  mergeOpen: controlledMergeOpen,
  initialMergeSourceId,
  onMergeOpenChange,
}: PersonCardViewProps) {
  const { t, locale } = useI18n();
  const isCompact = useIsCompactViewport();
  const isValidId = Number.isInteger(personId) && personId > 0;
  const [revokeTarget, setRevokeTarget] = useState<PersonGrant | null>(null);
  const [levelTarget, setLevelTarget] = useState<PersonGrant | null>(null);
  const [editOpen, setEditOpen] = useState(false);
  const [localMergeOpen, setLocalMergeOpen] = useState(false);
  const mergeOpen = controlledMergeOpen ?? localMergeOpen;
  const setMergeOpen = onMergeOpenChange ?? setLocalMergeOpen;
  const [reactivateOpen, setReactivateOpen] = useState(false);
  const [offboardOpen, setOffboardOpen] = useState(false);
  const [retireServiceOpen, setRetireServiceOpen] = useState(false);
  const [changeOwnerOpen, setChangeOwnerOpen] = useState(false);
  const meQuery = useQuery(meQueryOptions());
  const isAdminUser = meQuery.data?.role === "admin";
  const settingsQuery = useQuery(effectiveSettingsQueryOptions());
  const applyRefetchInterval = useApplyWait<PersonCard>({
    key: personId,
    isPending: (data) => isAdminUser && hasInFlightPersonOperations(data),
  });
  const personQuery = useQuery({
    ...personDetailQueryOptions(isValidId ? personId : 1),
    enabled: isValidId,
    refetchInterval: applyRefetchInterval,
  });

  if (!isValidId) {
    return <NotFoundState />;
  }

  if (personQuery.error instanceof ApiError) {
    if (personQuery.error.is("not_found")) {
      return <NotFoundState />;
    }
    if (personQuery.error.is("forbidden")) {
      return (
        <NoAccessState
          requiredAccess="authenticated"
          description={getErrorDisplay(personQuery.error, locale).description}
        />
      );
    }
  }

  const summaryLabel = t("people.tab.access");
  const headerClass = isAdminUser ? "person-page-head person-page-head-admin" : "person-page-head";

  if (personQuery.isLoading) {
    return (
      <div className="stack">
        <PageHeadSkeleton
          className={headerClass}
          summaryLabel={summaryLabel}
          titleMark="person"
          crumbs
          lead
          who
          actions={
            isAdminUser ||
            meQuery.data?.person.id === personId ||
            canRequestForOthers(settingsQuery.data, meQuery.data)
          }
          tabs
        />
        <Panel>
          <SkeletonRows rows={4} />
        </Panel>
      </div>
    );
  }

  if (personQuery.isError && !personQuery.data) {
    return (
      <div className="stack">
        <PageHead
          title={t("people.title")}
          summary={{ state: "unavailable", label: summaryLabel }}
        />
        <Panel>
          <BlockErrorState
            description={getErrorDisplay(personQuery.error, locale).description}
            onRetry={() => void personQuery.refetch()}
          />
        </Panel>
      </div>
    );
  }

  const card = personQuery.data;
  if (!card) {
    return <NotFoundState />;
  }

  const { person } = card;
  const viewer = { me: meQuery.data, settings: settingsQuery.data };
  const isAdmin = meQuery.data?.role === "admin";
  const isOwnPage = meQuery.data?.person.id === person.id;
  const isMerged = Boolean(person.mergedInto);
  const isServiceIdentity = person.kind === "service";
  const isServiceIdentityOwner =
    isServiceIdentity && Boolean(person.owner?.id && person.owner.id === meQuery.data?.person.id);
  const canRetireServiceIdentity =
    isServiceIdentity &&
    person.status === "active" &&
    !isMerged &&
    (isAdmin || isServiceIdentityOwner);
  const canChangeServiceOwner =
    isServiceIdentity && person.status === "active" && !isMerged && isAdmin && !card.authUser;
  const canMergePerson =
    isAdmin &&
    !isOwnPage &&
    !(isServiceIdentity && person.owner) &&
    person.status !== "disabled" &&
    !isMerged &&
    !card.offboarding &&
    !card.offboardingPlan;
  const firstName = getFirstName(person.fullName);
  const statusBadge = getPersonStatusBadge(person.status);

  const activeGrants = card.grants.filter((g) => g.status !== "revoked");
  const perpetualCount = activeGrants.filter((g) => !g.expiresAt).length;
  const withExpiryCount = activeGrants.length - perpetualCount;
  const expiringSoonCount = activeGrants.filter((g) => {
    if (!g.expiresAt) return false;
    return calcTermProgress(g.validFrom, g.expiresAt).tone !== "default";
  }).length;

  const canRequestForPerson =
    person.status !== "disabled" &&
    !isMerged &&
    (isOwnPage || isServiceIdentityOwner || canRequestForOthers(settingsQuery.data, meQuery.data));

  const offboardingSummary = card.offboarding ? summarizeOffboarding(card.offboarding) : null;
  const showSummary = card.accessVisible && activeGrants.length > 0;
  const leadText = offboardingSummary
    ? offboardingSummary.failedCount > 0
      ? t("offboarding.leadFailed", {
          done: offboardingSummary.doneSteps,
          total: offboardingSummary.totalSteps,
          failed: offboardingSummary.failedCount,
        })
      : offboardingSummary.isInProgress
        ? t("offboarding.leadInProgress", {
            done: offboardingSummary.doneSteps,
            total: offboardingSummary.totalSteps,
          })
        : t("people.cardLeadDisabled")
    : isMerged
      ? t("people.cardLeadMerged")
      : person.status === "disabled"
        ? t("people.cardLeadDisabled")
        : !card.accessVisible
          ? t("people.cardLeadHidden")
          : activeGrants.length === 0
            ? t("people.cardLeadNoAccess")
            : undefined;

  const tabItems: TabItem<PersonTab>[] = [
    {
      value: "access",
      label: t("people.tab.access"),
      count: card.accessVisible ? activeGrants.length : undefined,
    },
    {
      value: "history",
      label: t("people.tab.history"),
      count: card.historyVisible ? card.history.length : undefined,
    },
    {
      value: "owns",
      label: t("people.tab.owns"),
      count: card.owns.length,
    },
    ...(isAdmin
      ? [
          {
            value: "accounts" as const,
            label: t("people.tab.accounts"),
            count: card.accounts?.length,
          },
          {
            value: "sign-in" as const,
            label: t("people.tab.signIn"),
          },
          ...(card.offboarding || (person.status === "disabled" && !isMerged)
            ? [
                {
                  value: "offboarding" as const,
                  label: t("people.tab.offboarding"),
                },
              ]
            : []),
        ]
      : []),
  ];

  const activeTab: PersonTab = tab;
  const showAdminActionSlot = isAdmin && !isMerged;
  const headerActions =
    showAdminActionSlot ||
    canChangeServiceOwner ||
    canRetireServiceIdentity ||
    canRequestForPerson ? (
      <>
        {showAdminActionSlot ? (
          <PersonAdminActions
            card={card}
            me={meQuery.data}
            isOwnPage={isOwnPage}
            onEditClick={() => setEditOpen(true)}
            onMergeClick={() => setMergeOpen(true)}
            onReactivateClick={() => setReactivateOpen(true)}
            onOffboardClick={() => setOffboardOpen(true)}
            onOpenOffboardingTab={() => onTabChange("offboarding")}
            showProgressShortcut={activeTab !== "offboarding"}
          />
        ) : null}
        {canChangeServiceOwner ? (
          <Button variant="secondary" size="sm" onClick={() => setChangeOwnerOpen(true)}>
            {person.owner
              ? t("serviceIdentities.owner.changeAction")
              : t("serviceIdentities.owner.assignAction")}
          </Button>
        ) : null}
        {canRetireServiceIdentity ? (
          <Button variant="danger" size="sm" onClick={() => setRetireServiceOpen(true)}>
            {t("serviceIdentities.retire.action")}
          </Button>
        ) : null}
        {canRequestForPerson ? (
          <SpaHrefLink
            href={isOwnPage ? "/catalog" : `/catalog?for=${person.id}`}
            className="btn p"
          >
            {isOwnPage
              ? t("people.requestAccess")
              : t("people.requestAccessFor", { name: firstName })}
          </SpaHrefLink>
        ) : null}
      </>
    ) : undefined;

  const summarySegments = [
    ...(perpetualCount > 0
      ? [{ tone: "ink" as const, value: perpetualCount, label: t("people.accessSummary.noExpiry") }]
      : []),
    ...(withExpiryCount > 0
      ? [
          {
            tone: expiringSoonCount > 0 ? ("warn" as const) : ("neutral" as const),
            value: withExpiryCount,
            label: t("people.accessSummary.withExpiry"),
          },
        ]
      : []),
  ];

  const departmentRole = [person.team, person.title].filter(Boolean).join(" · ");

  return (
    <div className={["stack", isCompact ? "gap-ui-16" : "gap-ui-24"].join(" ")}>
      <PageHead
        className={headerClass}
        crumbs={
          <>
            <Link to="/people">{t("nav.people")}</Link>
            <span aria-hidden="true">/</span>
            <span className="mono">{person.login}</span>
          </>
        }
        title={
          <span className="row gap-ui-12">
            <Avatar
              seed={person.login}
              kind={mapPersonAvatarKind(person.kind)}
              size={56}
              label={person.fullName}
            />
            <span className="min-w-0">{person.fullName}</span>
          </span>
        }
        lead={leadText}
        reserveLead
        who={
          <>
            <StatusBadge
              label={t(statusBadge.labelKey)}
              tone={statusBadge.tone}
              shape={statusBadge.shape}
            />
            {isMerged ? <Tag>{t("people.mergedTag")}</Tag> : null}
            <span>{t(getPersonKindLabelKey(person.kind))}</span>
            <span className="mono">{person.login}</span>
            {isServiceIdentity && person.owner ? (
              <span>
                {t("people.sidebar.owner")}:{" "}
                <PersonLink person={person.owner} viewer={viewer} variant="inline" />
              </span>
            ) : null}
            {departmentRole ? <span>{departmentRole}</span> : null}
            {isOwnPage ? <Link to="/access">{t("nav.myAccess")}</Link> : null}
          </>
        }
        summary={
          personQuery.isError || !showSummary
            ? { state: "unavailable", label: summaryLabel }
            : {
                state: "ready",
                label: summaryLabel,
                figure: activeGrants.length,
                unit: selectPlural(activeGrants.length, locale, {
                  one: t("people.accessSummary.unitOne"),
                  other: t("people.accessSummary.unitOther"),
                }),
                tone: expiringSoonCount > 0 ? "warn" : "default",
                segments: summarySegments,
              }
        }
        actions={headerActions}
        tabs={
          <Tabs
            ariaLabel={t("people.tabsAria")}
            value={activeTab}
            onValueChange={onTabChange}
            items={tabItems}
          />
        }
      />

      {personQuery.isError && personQuery.data ? (
        <LostConnectionBanner
          lastDataAt={personQuery.dataUpdatedAt}
          onRetry={() => void personQuery.refetch()}
        />
      ) : null}

      {person.mergedInto ? (
        <Banner tone="warn">
          {linkInText(
            t("people.mergedBanner"),
            "person",
            <PersonLink person={person.mergedInto} viewer={viewer} variant="inline" />,
          )}
        </Banner>
      ) : null}

      {isAdmin && card.offboardingPlan ? (
        <OffboardingPlanBanner
          card={card}
          plan={card.offboardingPlan}
          me={meQuery.data}
          isOwnPage={isOwnPage}
        />
      ) : null}

      <div className="cols">
        <div className="stack">
          {activeTab === "access" ? (
            <>
              {isAdmin && card.offboarding ? (
                <OffboardingNowBannerPanel
                  card={card}
                  onOpenOffboardingTab={() => onTabChange("offboarding")}
                />
              ) : null}
              {card.accessVisible && card.bundleGrants.length > 0 ? (
                <PersonBundleGrantsPanel
                  personName={person.fullName}
                  bundleGrants={card.bundleGrants}
                  isAdmin={isAdmin}
                  readOnly={isMerged}
                  viewer={viewer}
                />
              ) : null}

              <Panel>
                <PanelHeader
                  title={t("people.tab.access")}
                  actions={
                    isOwnPage ? (
                      <Link to="/access" className="btn t">
                        {t("nav.myAccess")}
                      </Link>
                    ) : undefined
                  }
                />
                <PanelBody>
                  {!card.accessVisible ? (
                    <EmptyState
                      variant="inline"
                      title={t(getAccessHiddenTitleKey(settingsQuery.data))}
                      description={t("people.accessHiddenBody", { name: firstName })}
                    />
                  ) : activeGrants.length === 0 ? (
                    <EmptyState
                      art="empty"
                      title={t("people.accessEmptyTitle")}
                      description={t("people.accessEmptyBody")}
                    />
                  ) : (
                    <GrantsTable
                      grants={activeGrants}
                      me={meQuery.data}
                      onRevokeGrant={setRevokeTarget}
                      onChangeLevel={setLevelTarget}
                      viewer={viewer}
                      readOnly={isMerged}
                    />
                  )}
                </PanelBody>
                {card.accessVisible && activeGrants.length > 0 ? (
                  <PanelFooter
                    count={t("people.accessFooterCount", { count: activeGrants.length })}
                    note={
                      isAdmin
                        ? t("people.accessFooterNoteAdmin")
                        : t(getAccessFooterNoteKey(settingsQuery.data))
                    }
                  />
                ) : null}
              </Panel>

              {meQuery.data && (isAdmin || isOwnPage) ? (
                <SshCertificatesPanel
                  key={`${meQuery.data.person.id}:${meQuery.data.role}:${person.id}`}
                  personId={person.id}
                  viewerId={meQuery.data.person.id}
                  isAdmin={isAdmin}
                />
              ) : null}

              {isAdmin ? <VpnDevicesPanel personId={person.id} readOnly={isMerged} /> : null}

              {isServiceIdentity &&
              (isServiceIdentityOwner || isAdmin) &&
              activeGrants.length > 0 ? (
                <ServiceCredentialsPanel
                  grants={activeGrants}
                  ownerPersonId={person.owner?.id}
                  canIssue={isServiceIdentityOwner && person.status === "active" && !isMerged}
                />
              ) : null}

              {!isServiceIdentity &&
              card.serviceIdentities !== undefined &&
              (card.serviceIdentities.length > 0 ||
                (isOwnPage && settingsQuery.data?.serviceIdentitiesEnabled === true)) ? (
                <Panel>
                  <PanelHeader
                    title={t("people.serviceIdentities.title")}
                    actions={
                      isOwnPage ? (
                        <Link to="/service-identities" className="btn t">
                          {t("people.serviceIdentities.manageLink")}
                        </Link>
                      ) : undefined
                    }
                  />
                  <PanelBody>
                    {card.serviceIdentities.length === 0 ? (
                      <EmptyState
                        variant="inline"
                        title={t("people.serviceIdentities.emptyTitle")}
                        description={t("people.serviceIdentities.emptyBody")}
                      />
                    ) : (
                      card.serviceIdentities.map((si) => {
                        const siActive = si.status === "active";
                        return (
                          <div key={si.id} className="li items-start">
                            <Avatar seed={si.login} kind="service" size={24} label={si.fullName} />
                            <div className="col flex-fill min-w-0 gap-ui-4">
                              <div className="row gap-ui-8 flex-wrap">
                                <SpaHrefLink
                                  href={`/people/${si.id}`}
                                  className="b cut"
                                  title={si.fullName}
                                >
                                  {si.fullName}
                                </SpaHrefLink>
                                <span className="sm mu mono cut" title={si.login}>
                                  {si.login}
                                </span>
                              </div>
                              {si.purpose ? <span className="sm mu">{si.purpose}</span> : null}
                            </div>
                            <StatusBadge
                              label={
                                siActive
                                  ? t("serviceIdentities.statusActive")
                                  : t("serviceIdentities.statusRetired")
                              }
                              tone={siActive ? "default" : "muted"}
                              shape={siActive ? "check" : "cross"}
                            />
                          </div>
                        );
                      })
                    )}
                  </PanelBody>
                </Panel>
              ) : null}

              <Panel>
                <PanelHeader
                  title={t("people.recentActivity")}
                  subtitle={card.historyVisible ? t("people.historyNewestFirst") : undefined}
                  actions={
                    card.historyVisible && card.history.length > 0 ? (
                      <button
                        type="button"
                        className="btn t"
                        onClick={() => onTabChange("history")}
                      >
                        {t("people.allRequestsAndHistory")}
                      </button>
                    ) : undefined
                  }
                />
                <PanelBody>
                  {!card.historyVisible ? (
                    <EmptyState
                      variant="inline"
                      title={t("people.historyHiddenTitle", { name: firstName })}
                      description={t("people.historyHiddenBody", { name: firstName })}
                    />
                  ) : card.history.length === 0 ? (
                    <EmptyState
                      variant="inline"
                      title={t("people.historyEmptyTitle")}
                      description={t("people.historyEmptyBody")}
                    />
                  ) : (
                    <ActivityFeed entries={card.history} limit={3} viewer={viewer} />
                  )}
                </PanelBody>
              </Panel>
            </>
          ) : null}

          {activeTab === "history" ? (
            <Panel>
              <PanelHeader
                title={t("people.tab.history")}
                subtitle={card.historyVisible ? t("people.historyNewestFirst") : undefined}
              />
              <PanelBody>
                {!card.historyVisible ? (
                  <EmptyState
                    variant="inline"
                    title={t("people.historyHiddenTitle", { name: firstName })}
                    description={t("people.historyHiddenBody", { name: firstName })}
                  />
                ) : card.history.length === 0 ? (
                  <EmptyState
                    art="empty"
                    title={t("people.historyEmptyTitle")}
                    description={t("people.historyEmptyBody")}
                  />
                ) : (
                  <ActivityFeed entries={card.history} viewer={viewer} />
                )}
              </PanelBody>
            </Panel>
          ) : null}

          {activeTab === "owns" ? (
            <Panel>
              <PanelHeader title={t("people.tab.owns")} />
              <PanelBody>
                {card.owns.length === 0 ? (
                  <EmptyState
                    art="empty"
                    title={t("people.ownsEmptyTitle")}
                    description={t("people.ownsEmptyBody")}
                  />
                ) : (
                  <OwnsTable items={card.owns} />
                )}
              </PanelBody>
            </Panel>
          ) : null}

          {activeTab === "accounts" ? (
            !isAdmin ? (
              <NoAccessState requiredAccess="admin" />
            ) : (
              <PersonAccountsPanel key={person.id} card={card} me={meQuery.data} />
            )
          ) : null}

          {activeTab === "sign-in" ? (
            !isAdmin ? (
              <NoAccessState requiredAccess="admin" />
            ) : (
              <Panel>
                <PanelHeader
                  title={t("people.tab.signIn")}
                  actions={
                    isMerged ? undefined : (
                      <SpaHrefLink href="/admin/users" className="btn s">
                        {t("nav.usersRoles")}
                      </SpaHrefLink>
                    )
                  }
                />
                {!card.authUser ? (
                  <PanelBody>
                    <EmptyState
                      variant="inline"
                      title={t("people.signInNoneTitle")}
                      description={t("people.signInNoneBody")}
                    />
                  </PanelBody>
                ) : (
                  <PanelBody pad>
                    <div className="col gap-ui-4">
                      <dl className="dl flex flex-col gap-4 m-0">
                        <div className="flex flex-col gap-1">
                          <dt className="sm mu">{t("people.signInUserId")}</dt>
                          <dd className="m-0 mono">{card.authUser.id}</dd>
                        </div>
                        <div className="flex flex-col gap-1">
                          <dt className="sm mu">{t("people.colRole")}</dt>
                          <dd className="m-0">
                            {card.authUser.role === "admin"
                              ? t("shell.role.admin")
                              : t("shell.role.employee")}
                          </dd>
                        </div>
                        <div className="flex flex-col gap-1">
                          <dt className="sm mu">{t("people.signInStatus")}</dt>
                          <dd className="m-0">
                            {card.authUser.banned ? (
                              <StatusBadge
                                label={t("people.signInBlocked")}
                                tone="err"
                                shape="cross"
                              />
                            ) : (
                              <StatusBadge
                                label={t("status.active")}
                                tone="default"
                                shape="check"
                              />
                            )}
                          </dd>
                        </div>
                        {card.authUser.banReason ? (
                          <div className="flex flex-col gap-1">
                            <dt className="sm mu">{t("people.signInBanReason")}</dt>
                            <dd className="m-0">{card.authUser.banReason}</dd>
                          </div>
                        ) : null}
                      </dl>
                      <PersonSignInMethodsPanel personId={person.id} />
                    </div>
                  </PanelBody>
                )}
              </Panel>
            )
          ) : null}
          {activeTab === "offboarding" ? (
            !isAdmin ? (
              <NoAccessState requiredAccess="admin" />
            ) : (
              <OffboardingProgressView
                card={card}
                canStartOffboard={
                  !isOwnPage &&
                  !isMerged &&
                  !card.offboardingPlan &&
                  !isLastAdminTarget(card, meQuery.data)
                }
                onOpenOffboardDialog={() => setOffboardOpen(true)}
                canReactivate={!isOwnPage && !isMerged}
                onOpenReactivateDialog={() => setReactivateOpen(true)}
              />
            )
          ) : null}
        </div>

        <aside className="stack">
          {isAdmin && activeTab === "offboarding" && card.offboarding ? (
            <OffboardingSidebarPanel card={card} offboarding={card.offboarding} />
          ) : null}
          <Panel>
            <PanelHeader title={t("people.sidebar.details")} />
            <PanelBody pad>
              <dl className="dl flex flex-col gap-4 m-0">
                <div className="flex flex-col gap-1">
                  <dt className="sm mu">{t("people.colPerson")}</dt>
                  <dd className="m-0 b">{person.fullName}</dd>
                </div>
                <div className="flex flex-col gap-1">
                  <dt className="sm mu">{t("people.colLogin")}</dt>
                  <dd className="m-0 mono">{person.login}</dd>
                </div>
                <div className="flex flex-col gap-1">
                  <dt className="sm mu">{t("people.colType")}</dt>
                  <dd className="m-0">{t(getPersonKindLabelKey(person.kind))}</dd>
                </div>
                <div className="flex flex-col gap-1">
                  <dt className="sm mu">{t("people.colStatus")}</dt>
                  <dd className="m-0">
                    <StatusBadge
                      label={t(statusBadge.labelKey)}
                      tone={statusBadge.tone}
                      shape={statusBadge.shape}
                    />
                  </dd>
                </div>
                {isServiceIdentity ? (
                  <>
                    <div className="flex flex-col gap-1">
                      <dt className="sm mu">{t("people.sidebar.owner")}</dt>
                      <dd className="m-0">
                        {person.owner ? (
                          <PersonLink person={person.owner} viewer={viewer} variant="inline" />
                        ) : (
                          "\u2014"
                        )}
                      </dd>
                    </div>
                    <div className="flex flex-col gap-1">
                      <dt className="sm mu">{t("people.sidebar.purpose")}</dt>
                      <dd className="m-0">{person.purpose ?? "\u2014"}</dd>
                    </div>
                  </>
                ) : null}
                {!isServiceIdentity || person.team ? (
                  <div className="flex flex-col gap-1">
                    <dt className="sm mu">{t("people.colDepartment")}</dt>
                    <dd className="m-0">{person.team ?? "\u2014"}</dd>
                  </div>
                ) : null}
                {!isServiceIdentity || person.title ? (
                  <div className="flex flex-col gap-1">
                    <dt className="sm mu">{t("people.colTitle")}</dt>
                    <dd className="m-0">{person.title ?? "\u2014"}</dd>
                  </div>
                ) : null}
                {isAdmin && person.email ? (
                  <div className="flex flex-col gap-1">
                    <dt className="sm mu">{t("people.colEmail")}</dt>
                    <dd className="m-0 mono break-all">{person.email}</dd>
                  </div>
                ) : null}
                <div className="flex flex-col gap-1">
                  <dt className="sm mu">{t("people.sidebar.createdAt")}</dt>
                  <dd className="m-0 mono">{formatDate(person.createdAt, locale, "short")}</dd>
                </div>
                {person.mergedInto ? (
                  <div className="flex flex-col gap-1">
                    <dt className="sm mu">{t("people.sidebar.mergedInto")}</dt>
                    <dd className="m-0">
                      <PersonLink person={person.mergedInto} viewer={viewer} variant="inline" />
                    </dd>
                  </div>
                ) : null}
                {person.disabledAt ? (
                  <div className="flex flex-col gap-1">
                    <dt className="sm mu">
                      {isMerged ? t("people.sidebar.mergedAt") : t("people.sidebar.disabledAt")}
                    </dt>
                    <dd className="m-0 mono">{formatDate(person.disabledAt, locale, "short")}</dd>
                  </div>
                ) : null}
              </dl>
            </PanelBody>
          </Panel>
        </aside>
      </div>

      {levelTarget ? (
        <ChangeGrantLevelDialog
          key={levelTarget.id}
          grant={levelTarget}
          person={person}
          onClose={() => setLevelTarget(null)}
        />
      ) : null}

      {canRetireServiceIdentity ? (
        <RetireServiceIdentityDialog
          open={retireServiceOpen}
          target={{ id: person.id, fullName: person.fullName, login: person.login }}
          scope={isAdmin ? "admin" : "me"}
          onOpenChange={setRetireServiceOpen}
        />
      ) : null}

      {canChangeServiceOwner ? (
        <ChangeServiceIdentityOwnerDialog
          open={changeOwnerOpen}
          serviceIdentity={{ id: person.id, fullName: person.fullName, owner: person.owner }}
          onOpenChange={setChangeOwnerOpen}
        />
      ) : null}

      {isAdmin && !isMerged ? (
        <>
          <EditPersonDialog
            open={editOpen}
            person={person}
            isOwnPage={isOwnPage}
            onOpenChange={setEditOpen}
          />
          {canMergePerson ? (
            <MergePersonPanel
              key={person.id}
              open={mergeOpen}
              card={card}
              me={meQuery.data}
              settings={settingsQuery.data}
              initialSourceId={initialMergeSourceId}
              onOpenChange={setMergeOpen}
            />
          ) : null}
          <ReactivatePersonDialog
            open={reactivateOpen}
            card={card}
            onOpenChange={setReactivateOpen}
          />
          <RevokeGrantDialog
            personName={person.fullName}
            grant={revokeTarget}
            onOpenChange={(open) => {
              if (!open) setRevokeTarget(null);
            }}
          />
          <OffboardPersonDialog
            open={offboardOpen}
            card={card}
            onOpenChange={setOffboardOpen}
            onStarted={() => onTabChange("offboarding")}
          />
        </>
      ) : null}
    </div>
  );
}
