import { GITHUB_CONNECTOR_TYPE } from "@dopusk/connector-github/schema";
import { SSH_CA_CONNECTOR_TYPE } from "@dopusk/connector-ssh-ca/schema";
import { VPN_CONNECTOR_TYPE } from "@dopusk/connector-vpn/schema";
import type { MyGrant, RevokeReason } from "@dopusk/contract";
import { formatRelativeTime, formatUnitDays, formatUtcDate, selectPlural } from "@dopusk/i18n";
import { getReasonText } from "@dopusk/i18n/client";
import {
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
  SystemMark,
  Tabs,
  Tag,
  TermBar,
} from "@dopusk/ui";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { createColumnHelper, tableFeatures, useTable } from "@tanstack/react-table";
import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import { grantsMineQueryOptions, meQueryOptions, useEffectiveSettings } from "../../services";
import { MyBundlesSection } from "../bundles/MyBundlesSection";
import { CoverageBadge } from "../catalog/CoverageBadge";
import { ActionHint } from "../lists/ActionHint";
import { formatCountWithMore, ShowMoreButton } from "../lists/ShowMoreButton";
import { TableMeta } from "../lists/TableMeta";
import { useInfiniteList } from "../lists/useInfiniteList";
import { accessLevelLabel } from "../request-form/accessLevel";
import { RetryRevokeButton } from "../resource-card/RetryRevokeButton";
import { BlockErrorState, LostConnectionBanner } from "../shell/StateScreens";
import { ChangeGrantLevelDialog } from "./ChangeGrantLevelDialog";
import { reconcileConnectionDatabase } from "./connectionUi";
import { DATABASE_DIALOG_POPUP_CLASS, DatabaseConnectionDialog } from "./DatabaseConnectionDialog";
import { DatabasePasswordDialog } from "./DatabasePasswordDialog";
import { ExtendGrantDialog } from "./ExtendGrantDialog";
import { GiveUpGrantDialog } from "./GiveUpGrantDialog";
import {
  computeDaysLeft,
  computeTotalDays,
  isExpiringSoon,
  isGrantEligibleForEarlyExtend,
  isGrantEligibleForExtendButton,
  parseServerTimeMs,
} from "./grantDates";
import { SshCertificateDialog } from "./SshCertificateDialog";
import { VpnProfileDialog } from "./VpnProfileDialog";

type MyAccessTab = "active" | "history";
type MyAccessFilter = "all" | "expiring" | "privileged";
type DatabaseDialogState =
  | null
  | { kind: "connection"; grantId: number }
  | { kind: "password"; grantId: number; personId: number };

export interface MyAccessViewProps {
  tab: MyAccessTab;
  queryText: string;
  filter: MyAccessFilter;
  extendGrantId?: number;
  onTabChange: (tab: MyAccessTab) => void;
  onQueryChange: (q: string | undefined) => void;
  onFilterChange: (filter: MyAccessFilter) => void;
  onExtendGrantIdChange: (grantId: number | undefined) => void;
}

const GROUP_THRESHOLD = 7;
const grantsTableFeatures = tableFeatures({});
const activeColumnHelper = createColumnHelper<typeof grantsTableFeatures, MyGrant>();
const historyColumnHelper = createColumnHelper<typeof grantsTableFeatures, MyGrant>();

function matchesQuery(grant: MyGrant, normalizedQuery: string): boolean {
  if (!normalizedQuery) return true;
  return (
    grant.entitlement.name.toLowerCase().includes(normalizedQuery) ||
    grant.entitlement.code.toLowerCase().includes(normalizedQuery) ||
    grant.system.name.toLowerCase().includes(normalizedQuery) ||
    grant.system.code.toLowerCase().includes(normalizedQuery)
  );
}

function sortActiveGrants(grants: readonly MyGrant[]): MyGrant[] {
  return [...grants].sort((a, b) => {
    const aHasExpiry = Boolean(a.expiresAt);
    const bHasExpiry = Boolean(b.expiresAt);
    if (aHasExpiry && !bHasExpiry) return -1;
    if (!aHasExpiry && bHasExpiry) return 1;
    if (a.expiresAt && b.expiresAt) {
      const diff = Date.parse(a.expiresAt) - Date.parse(b.expiresAt);
      if (diff !== 0) return diff;
    }
    return a.id - b.id;
  });
}

function resolveRevokeReasonKey(reason?: RevokeReason) {
  switch (reason) {
    case "expired":
      return "reason.revoke.expired" as const;
    case "given_up":
      return "reason.revoke.given_up.self" as const;
    case "offboarding":
      return "reason.revoke.offboarding" as const;
    default:
      return "reason.revoke.manual" as const;
  }
}

function isEligibleSshGrant(grant: MyGrant, serverTimeMs: number): boolean {
  return (
    grant.system.connectorType === SSH_CA_CONNECTOR_TYPE &&
    grant.status === "active" &&
    (!grant.expiresAt || new Date(grant.expiresAt).getTime() > serverTimeMs)
  );
}

function isTriggerAvailable(trigger: HTMLButtonElement): boolean {
  if (!trigger.isConnected || trigger.disabled || trigger.hidden) return false;
  if (trigger.getClientRects().length === 0) return false;
  for (let element: HTMLElement | null = trigger; element; element = element.parentElement) {
    if (element.hidden) return false;
    const style = window.getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden") return false;
  }
  return true;
}

export function MyAccessView({
  tab,
  queryText,
  filter,
  extendGrantId,
  onTabChange,
  onQueryChange,
  onFilterChange,
  onExtendGrantIdChange,
}: MyAccessViewProps) {
  const { t, locale } = useI18n();
  const me = useQuery(meQueryOptions()).data;
  const canRetryRevoke = me?.role === "admin";
  const [sshSystem, setSshSystem] = useState<MyGrant["system"] | null>(null);

  const getGrantKey = useCallback((grant: MyGrant) => grant.id, []);

  const {
    query: activeQuery,
    items: allActive,
    canLoadMore: activeCanLoadMore,
  } = useInfiniteList({
    getOptions: (cursor) => grantsMineQueryOptions(cursor ? { cursor } : undefined),
    getItemKey: getGrantKey,
    loadAll:
      tab === "active" && (Boolean(queryText.trim()) || filter !== "all" || sshSystem !== null),
  });

  const {
    query: historyQuery,
    items: allHistory,
    canLoadMore: historyCanLoadMore,
  } = useInfiniteList({
    getOptions: (cursor) =>
      grantsMineQueryOptions(cursor ? { history: true, cursor } : { history: true }),
    getItemKey: getGrantKey,
    enabled: tab === "history",
    loadAll: tab === "history" && Boolean(queryText.trim()),
  });

  const effectiveSettingsQuery = useEffectiveSettings();

  const [filtersOpen, setFiltersOpen] = useState(false);
  const [extendTargetGrants, setExtendTargetGrants] = useState<readonly MyGrant[]>([]);
  const [extendDialogOpen, setExtendDialogOpen] = useState(false);
  const [levelTarget, setLevelTarget] = useState<MyGrant | null>(null);
  const [giveUpGrant, setGiveUpGrant] = useState<MyGrant | null>(null);
  const [vpnGrantId, setVpnGrantId] = useState<number | null>(null);
  const [dbDialog, setDbDialog] = useState<DatabaseDialogState>(null);
  const [connectionDatabase, setConnectionDatabase] = useState<Record<number, string>>({});
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const lastDbDialogGrantId = useRef<number | null>(null);
  const closeVpnProfile = useCallback(() => setVpnGrantId(null), []);
  const passwordGrantId = dbDialog?.kind === "password" ? dbDialog.grantId : null;
  const passwordAuth = allActive.find(
    (grant) => grant.id === passwordGrantId && grant.status === "active",
  )?.databaseConnection?.auth;
  const connectionDialogGrant =
    dbDialog?.kind === "connection" && tab === "active"
      ? allActive.find(
          (grant) =>
            grant.id === dbDialog.grantId &&
            grant.status === "active" &&
            Boolean(grant.databaseConnection),
        )
      : undefined;

  const serverTimeMs = parseServerTimeMs(
    activeQuery.data?.pages[0]?.serverTime ?? historyQuery.data?.pages[0]?.serverTime,
    activeQuery.dataUpdatedAt || historyQuery.dataUpdatedAt,
  );

  const sortedActive = useMemo(() => sortActiveGrants(allActive), [allActive]);

  const noExpiryCount = useMemo(() => allActive.filter((g) => !g.expiresAt).length, [allActive]);
  const withExpiryCount = allActive.length - noExpiryCount;

  const nowExpiringGrants = useMemo(
    () =>
      sortedActive.filter(
        (g) => !g.bundleManaged && isGrantEligibleForExtendButton(g, serverTimeMs),
      ),
    [sortedActive, serverTimeMs],
  );

  useEffect(() => {
    if (activeQuery.data) {
      setConnectionDatabase((prev) => reconcileConnectionDatabase(prev, allActive));
    }
  }, [activeQuery.data, allActive]);

  useEffect(() => {
    if (dbDialog?.kind !== "connection") return;
    const grant = allActive.find((item) => item.id === dbDialog.grantId);
    if (tab !== "active" || !grant || grant.status !== "active" || !grant.databaseConnection) {
      setDbDialog(null);
    }
  }, [dbDialog, tab, allActive]);

  useEffect(() => {
    if (dbDialog?.kind !== "password") return;
    if (!me || me.person.id !== dbDialog.personId) {
      setDbDialog(null);
    }
  }, [dbDialog, me]);

  const focusConnectionTrigger = useCallback((grantId: number) => {
    const trigger = document.querySelector<HTMLButtonElement>(
      `button[data-connection-grant-id="${grantId}"]`,
    );
    if (trigger && isTriggerAvailable(trigger)) {
      trigger.focus({ preventScroll: true });
    } else {
      searchInputRef.current?.focus();
    }
  }, []);

  useEffect(() => {
    if (dbDialog) {
      lastDbDialogGrantId.current = dbDialog.grantId;
      return;
    }
    const grantId = lastDbDialogGrantId.current;
    if (grantId === null) return;
    lastDbDialogGrantId.current = null;
    focusConnectionTrigger(grantId);
  }, [dbDialog, focusConnectionTrigger]);

  // A refresh re-creates the row cells (FlexRender takes each new column function for a new
  // component), which drops the focus of a connection button.
  const focusedBeforeCommit = document.activeElement;
  useLayoutEffect(() => {
    const grantId = focusedBeforeCommit?.getAttribute("data-connection-grant-id");
    if (!grantId || focusedBeforeCommit?.isConnected) return;
    const active = document.activeElement;
    if (active && active !== document.body && active !== focusedBeforeCommit) return;
    focusConnectionTrigger(Number(grantId));
  });

  useEffect(() => {
    if (!extendGrantId || !activeQuery.data) return;
    const match = allActive.find(
      (g) =>
        g.id === extendGrantId &&
        g.status === "active" &&
        Boolean(g.expiresAt) &&
        g.canExtend &&
        !g.pendingExtensionItemId,
    );
    if (match) {
      setExtendTargetGrants([match]);
      setExtendDialogOpen(true);
    }
  }, [extendGrantId, activeQuery.data, allActive]);

  const openExtendDialog = (grants: readonly MyGrant[]) => {
    setExtendTargetGrants(grants);
    setExtendDialogOpen(true);
  };

  const handleExtendOpenChange = (nextOpen: boolean) => {
    setExtendDialogOpen(nextOpen);
    if (!nextOpen && extendGrantId !== undefined) {
      onExtendGrantIdChange(undefined);
    }
  };

  const normalizedQuery = queryText.trim().toLowerCase();
  const hasActiveFilters = normalizedQuery.length > 0 || (tab === "active" && filter !== "all");

  const filteredActive = useMemo(() => {
    return sortedActive.filter((g) => {
      if (!matchesQuery(g, normalizedQuery)) return false;
      if (filter === "expiring") return isExpiringSoon(g, serverTimeMs);
      if (filter === "privileged") return g.entitlement.approvalClass === "privileged";
      return true;
    });
  }, [sortedActive, normalizedQuery, filter, serverTimeMs]);

  const filteredHistory = useMemo(
    () => allHistory.filter((g) => matchesQuery(g, normalizedQuery)),
    [allHistory, normalizedQuery],
  );

  const sshActionRows = new Map<string, number>();
  for (const grant of filteredActive) {
    if (isEligibleSshGrant(grant, serverTimeMs) && !sshActionRows.has(grant.system.code)) {
      sshActionRows.set(grant.system.code, grant.id);
    }
  }

  const showGroupHeaders = filteredActive.length >= GROUP_THRESHOLD;

  const activeGroups = useMemo(() => {
    const expiring: MyGrant[] = [];
    const withExpiry: MyGrant[] = [];
    const noExpiry: MyGrant[] = [];

    for (const grant of filteredActive) {
      if (!grant.expiresAt) {
        noExpiry.push(grant);
      } else if (isExpiringSoon(grant, serverTimeMs)) {
        expiring.push(grant);
      } else {
        withExpiry.push(grant);
      }
    }

    return [
      {
        id: "expiring",
        title: t("myAccess.grp.expiring"),
        note: t("myAccess.grp.expiringNote"),
        rows: expiring,
      },
      {
        id: "with-expiry",
        title: t("myAccess.grp.withExpiry"),
        note: t("myAccess.grp.withExpiryNote"),
        rows: withExpiry,
      },
      {
        id: "no-expiry",
        title: t("myAccess.grp.noExpiry"),
        note: t("myAccess.grp.noExpiryNote"),
        rows: noExpiry,
      },
    ];
  }, [filteredActive, serverTimeMs, t]);

  const formatExpiryText = (expiresAt: string): string => {
    const daysLeft = computeDaysLeft(expiresAt, serverTimeMs);
    if (daysLeft < 0) return t("myAccess.remaining.expired");
    if (daysLeft === 0) return t("myAccess.remaining.todayUntil");
    return formatRelativeTime(daysLeft, "day", locale);
  };

  const renderGrantMeta = (grant: MyGrant, history: boolean) => {
    const revokedAt = grant.revokedAt ?? grant.expiresAt ?? grant.validFrom;
    return (
      <TableMeta
        low={[t("common.grantedDate", { date: formatUtcDate(grant.validFrom, locale) })]}
        med={history ? [t("common.revokedDate", { date: formatUtcDate(revokedAt, locale) })] : []}
        lowFirst
      />
    );
  };

  const activeColumns = [
    activeColumnHelper.display({
      id: "access",
      header: () => t("myAccess.col.access"),
      cell: ({ row }) => {
        const grant = row.original;
        const subtitle = [
          grant.system.name,
          grant.entitlement.code,
          grant.level === undefined
            ? undefined
            : t("common.accessLevelValue", { level: accessLevelLabel(grant.level, t) }),
        ]
          .filter(Boolean)
          .join(" · ");
        return (
          <div className="cell-cut">
            <div className="row gap-ui-12 min-w-0">
              <SystemMark
                name={grant.system.name}
                code={grant.system.code}
                mark={grant.system.mark}
                iconAt={grant.system.iconAt}
                size={32}
              />
              <div className="col flex-1 min-w-0">
                <div className="row gap-ui-8 min-w-0">
                  <Link
                    to={`/catalog/${grant.entitlement.id}` as "/"}
                    className="b cut row-link"
                    title={grant.entitlement.name}
                  >
                    {grant.entitlement.name}
                  </Link>
                  {grant.entitlement.approvalClass === "privileged" ? (
                    <Tag>{t("common.privileged")}</Tag>
                  ) : null}
                </div>
                <span className="sm mu mono cut" title={subtitle}>
                  {subtitle}
                </span>
                {grant.sources.some((source) => source.kind === "bundle") ? (
                  <div className="bundle-origin-list">
                    {grant.sources
                      .filter((source) => source.kind === "bundle" && source.bundle)
                      .map((source) => (
                        <span key={source.bundleGrantId} className="sm mu">
                          {t("myAccess.bundles.viaPackage", { name: source.bundle?.name ?? "" })}
                        </span>
                      ))}
                    {grant.sources.some((source) => source.kind === "direct") ? (
                      <span className="sm mu">{t("myAccess.bundles.directSource")}</span>
                    ) : null}
                  </div>
                ) : null}
                {grant.status === "active" &&
                grant.system.connectorType === GITHUB_CONNECTOR_TYPE ? (
                  <span className="sm mu wrap-anywhere">{t("github.invitation.hint")}</span>
                ) : null}
                {grant.status === "active" && grant.covered ? (
                  <CoverageBadge covered={grant.covered} redundant />
                ) : null}
                {grant.status === "active" && grant.kubernetesUsername ? (
                  <div className="col gap-ui-4 sm mu">
                    <span className="wrap-anywhere">
                      {t("myAccess.kubernetes.username")}{" "}
                      <code className="mono">{grant.kubernetesUsername}</code>
                    </span>
                    <span>
                      {t("myAccess.kubernetes.whoami", { command: "kubectl auth whoami" })}
                    </span>
                  </div>
                ) : null}
              </div>
            </div>
          </div>
        );
      },
    }),
    activeColumnHelper.display({
      id: "granted",
      header: () => t("myAccess.col.granted"),
      cell: ({ row }) => {
        const grant = row.original;
        return (
          <div className="col">
            <span className="mono">{formatUtcDate(grant.validFrom, locale)}</span>
            {grant.origin === "import" ? (
              <span className="sm mu">{t("myAccess.origin.imported")}</span>
            ) : null}
          </div>
        );
      },
    }),
    activeColumnHelper.display({
      id: "expires",
      header: () => t("myAccess.col.expires"),
      cell: ({ row }) => {
        const grant = row.original;
        if (!grant.expiresAt) {
          return showGroupHeaders ? null : <span className="mu">{t("common.noExpiry")}</span>;
        }
        const daysLeft = computeDaysLeft(grant.expiresAt, serverTimeMs);
        const totalDays = computeTotalDays(grant.validFrom, grant.expiresAt);
        const ratio = daysLeft < 0 ? 0 : daysLeft / totalDays;
        const tone = daysLeft < 0 ? "err" : daysLeft < 14 ? "warn" : "default";
        const remainingLabel =
          daysLeft < 0
            ? t("myAccess.remaining.expired")
            : t("myAccess.remaining.ofTotal", {
                remaining: formatExpiryText(grant.expiresAt),
                total: formatUnitDays(totalDays, locale),
              });
        return (
          <div className="col gap-1">
            <TermBar
              dateLabel={formatUtcDate(grant.expiresAt, locale)}
              remainingLabel={remainingLabel}
              ratio={ratio}
              tone={tone}
            />
            {grant.origin === "import" && grant.status === "active" && daysLeft >= 0 ? (
              <span className="sm mu">
                {t("status.autoRevokeOn", { date: formatUtcDate(grant.expiresAt, locale) })}
              </span>
            ) : null}
          </div>
        );
      },
    }),
    activeColumnHelper.display({
      id: "status",
      header: () => t("myAccess.col.status"),
      cell: ({ row }) => {
        const grant = row.original;
        if (grant.status === "pending") {
          return <StatusBadge label={t("status.granting")} tone="now" shape="progress" />;
        }
        if (grant.status === "revoking") {
          return grant.lastRevokeError ? (
            <StatusBadge
              label={t("status.notRevokedLabel")}
              reason={getReasonText(locale, "connector", grant.lastRevokeError)}
              tone="err"
              shape="cross"
            />
          ) : (
            <StatusBadge label={t("status.revoking")} tone="now" shape="progress" />
          );
        }
        if (grant.status === "failed") {
          return <StatusBadge label={t("status.notGranted")} tone="err" shape="cross" />;
        }
        const pendingRequestId = grant.pendingLevelRequestId ?? grant.pendingExtensionRequestId;
        if (grant.pendingExtensionItemId || grant.pendingLevelItemId) {
          return (
            <div className="col gap-ui-4">
              <StatusBadge
                label={t(
                  grant.pendingLevelItemId
                    ? "status.levelChangePending"
                    : "status.extensionPending",
                )}
                tone="warn"
                shape="clock"
              />
              {pendingRequestId ? (
                <Link to={`/requests/${pendingRequestId}` as "/"} className="sm">
                  {t("myAccess.pendingRequestLink", { id: pendingRequestId })}
                </Link>
              ) : null}
            </div>
          );
        }
        if (isExpiringSoon(grant, serverTimeMs)) {
          return <StatusBadge label={t("status.active")} tone="warn" shape="clock" />;
        }
        return <StatusBadge label={t("status.active")} tone="default" shape="check" />;
      },
    }),
    activeColumnHelper.display({
      id: "actions",
      header: () => t("myAccess.col.actions"),
      cell: ({ row }) => {
        const grant = row.original;
        if (canRetryRevoke && grant.status === "revoking") {
          return <RetryRevokeButton grantId={grant.id} failed={Boolean(grant.lastRevokeError)} />;
        }
        if (grant.status !== "active") {
          return null;
        }
        const connectionAction = grant.databaseConnection ? (
          <Button
            variant="secondary"
            size="sm"
            aria-haspopup="dialog"
            aria-label={t("myAccess.connection.openAria", { resource: grant.entitlement.name })}
            data-connection-grant-id={grant.id}
            onClick={() => setDbDialog({ kind: "connection", grantId: grant.id })}
          >
            {t("myAccess.connection.title")}
          </Button>
        ) : null;
        const daysLeft = grant.expiresAt ? computeDaysLeft(grant.expiresAt, serverTimeMs) : null;
        if (daysLeft !== null && daysLeft < 0) {
          return (
            <span className="row gap-ui-4 app-mobile:flex-wrap">
              {connectionAction}
              <Link to={"/catalog" as "/"} className="btn s">
                {t("myAccess.action.requestAgain")}
              </Link>
            </span>
          );
        }

        const menuItems: PopoverMenuItem[] = [];
        if (sshActionRows.get(grant.system.code) === grant.id) {
          menuItems.push({
            id: "ssh-certificate",
            label: t("ssh.getCertificate"),
            onSelect: () => setSshSystem(grant.system),
          });
        }
        if (me && grant.system.connectorType === VPN_CONNECTOR_TYPE) {
          menuItems.push({
            id: "vpn-profile",
            label: t("myAccess.vpn.title"),
            onSelect: () => setVpnGrantId(grant.id),
          });
        }
        if (!grant.bundleManaged && isGrantEligibleForEarlyExtend(grant, serverTimeMs)) {
          menuItems.push({
            id: "extend-early",
            label: t("myAccess.action.extendEarly"),
            onSelect: () => openExtendDialog([grant]),
          });
        }
        if (!grant.bundleManaged && grant.canChangeLevel) {
          menuItems.push({
            id: "change-level",
            label: t("myAccess.level.action"),
            onSelect: () => setLevelTarget(grant),
          });
        }
        const canGiveUpGrant =
          !grant.bundleManaged || grant.sources.some((source) => source.kind === "direct");
        if (canGiveUpGrant) {
          menuItems.push({
            id: "give-up",
            label: t("myAccess.action.giveUp"),
            danger: true,
            onSelect: () => setGiveUpGrant(grant),
          });
        }

        const showExtendBtn =
          !grant.bundleManaged && isGrantEligibleForExtendButton(grant, serverTimeMs);

        return (
          <span className="row gap-ui-4 app-mobile:flex-wrap">
            {connectionAction}
            {showExtendBtn ? (
              <Button variant="secondary" size="sm" onClick={() => openExtendDialog([grant])}>
                {t("common.extend")}
              </Button>
            ) : null}
            {grant.bundleManaged && !canGiveUpGrant ? (
              <ActionHint align="end" text={t("myAccess.bundles.managedHint")} />
            ) : null}
            {menuItems.length > 0 ? (
              <PopoverMenu
                triggerVariant="icon"
                trigger={<MoreHorizontalIcon />}
                triggerLabel={t("myAccess.rowMoreAria", { resource: grant.entitlement.name })}
                items={menuItems}
              />
            ) : null}
          </span>
        );
      },
    }),
  ];

  const historyColumns = [
    historyColumnHelper.display({
      id: "access",
      header: () => t("myAccess.col.access"),
      cell: ({ row }) => {
        const grant = row.original;
        const subtitle = [
          grant.system.name,
          grant.entitlement.code,
          grant.level === undefined
            ? undefined
            : t("common.accessLevelValue", { level: accessLevelLabel(grant.level, t) }),
        ]
          .filter(Boolean)
          .join(" · ");
        return (
          <div className="cell-cut">
            <div className="row gap-ui-12 min-w-0">
              <SystemMark
                name={grant.system.name}
                code={grant.system.code}
                mark={grant.system.mark}
                iconAt={grant.system.iconAt}
                size={32}
              />
              <div className="col flex-1 min-w-0">
                <Link
                  to={`/catalog/${grant.entitlement.id}` as "/"}
                  className="b cut row-link"
                  title={grant.entitlement.name}
                >
                  {grant.entitlement.name}
                </Link>
                <span className="sm mu mono cut" title={subtitle}>
                  {subtitle}
                </span>
                {grant.sources.some((source) => source.kind === "bundle") ? (
                  <div className="bundle-origin-list">
                    {grant.sources
                      .filter((source) => source.kind === "bundle" && source.bundle)
                      .map((source) => (
                        <span key={source.bundleGrantId} className="sm mu">
                          {t("myAccess.bundles.viaPackage", { name: source.bundle?.name ?? "" })}
                        </span>
                      ))}
                    {grant.sources.some((source) => source.kind === "direct") ? (
                      <span className="sm mu">{t("myAccess.bundles.directSource")}</span>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </div>
          </div>
        );
      },
    }),
    historyColumnHelper.display({
      id: "granted",
      header: () => t("myAccess.col.granted"),
      cell: ({ row }) => {
        const grant = row.original;
        return (
          <div className="col">
            <span className="mono">{formatUtcDate(grant.validFrom, locale)}</span>
            {grant.origin === "import" ? (
              <span className="sm mu">{t("myAccess.origin.imported")}</span>
            ) : null}
          </div>
        );
      },
    }),
    historyColumnHelper.display({
      id: "revoked",
      header: () => t("myAccess.col.revoked"),
      cell: ({ row }) => {
        const grant = row.original;
        const revokedAt = grant.revokedAt ?? grant.expiresAt ?? grant.validFrom;
        return <span className="mono">{formatUtcDate(revokedAt, locale)}</span>;
      },
    }),
    historyColumnHelper.display({
      id: "reason",
      header: () => t("myAccess.col.reason"),
      cell: ({ row }) => {
        const grant = row.original;
        return (
          <StatusBadge
            label={t(resolveRevokeReasonKey(grant.revokeReason))}
            tone="muted"
            shape="circle"
          />
        );
      },
    }),
    historyColumnHelper.display({
      id: "actions",
      header: () => t("myAccess.col.actions"),
      cell: () => (
        <span>
          <Link to={"/catalog" as "/"} className="btn s">
            {t("myAccess.action.requestAgain")}
          </Link>
        </span>
      ),
    }),
  ];

  const activeTable = useTable({
    features: grantsTableFeatures,
    columns: activeColumns,
    data: filteredActive,
    getRowId: (row) => String(row.id),
  });

  const historyTable = useTable({
    features: grantsTableFeatures,
    columns: historyColumns,
    data: filteredHistory,
    getRowId: (row) => String(row.id),
  });

  const activeRowMap = new Map(activeTable.getCoreRowModel().rows.map((r) => [r.original.id, r]));

  const summaryLabel = t("myAccess.summary.aria");
  const activeQueryInErrorWithData =
    tab === "active" && activeQuery.isError && Boolean(activeQuery.data);
  const historyQueryInErrorWithData =
    tab === "history" && historyQuery.isError && Boolean(historyQuery.data);

  const nowHeading = selectPlural(nowExpiringGrants.length, locale, {
    one: t("myAccess.now.expiringOne", { count: nowExpiringGrants.length }),
    few: t("myAccess.now.expiringFew", { count: nowExpiringGrants.length }),
    other: t("myAccess.now.expiringOther", { count: nowExpiringGrants.length }),
  });

  const nowItemsSummary = nowExpiringGrants
    .map((g) => `${g.entitlement.name} — ${g.expiresAt ? formatExpiryText(g.expiresAt) : ""}`)
    .join(", ");

  const nowDescription =
    nowExpiringGrants.length === 1
      ? t("myAccess.now.noteSingle", { item: nowItemsSummary })
      : t("myAccess.now.noteMultiple", { items: nowItemsSummary });

  const nowActionLabel =
    nowExpiringGrants.length === 1
      ? t("common.extend")
      : nowExpiringGrants.length === 2
        ? t("myAccess.now.extendBoth")
        : t("myAccess.now.extendAll", { count: nowExpiringGrants.length });

  const resetFilters = () => {
    onQueryChange(undefined);
    onFilterChange("all");
  };

  const filterOptions = [
    { value: "all" as const, label: t("myAccess.filter.all") },
    { value: "expiring" as const, label: t("myAccess.filter.expiring") },
    { value: "privileged" as const, label: t("myAccess.filter.privileged") },
  ];

  const activeColMeta: Record<string, { label?: string; priorityClass?: string }> = {
    granted: { label: t("myAccess.col.granted"), priorityClass: "col-p-low" },
    expires: { label: t("myAccess.col.expires"), priorityClass: "col-fit" },
    status: { label: t("myAccess.col.status"), priorityClass: "col-fit" },
  };

  const historyColMeta: Record<string, { label?: string; priorityClass?: string }> = {
    granted: { label: t("myAccess.col.granted"), priorityClass: "col-p-low" },
    revoked: { label: t("myAccess.col.revoked"), priorityClass: "col-p-med" },
    reason: { label: t("myAccess.col.reason") },
  };

  return (
    <div className="stack">
      <PageHead
        title={t("myAccess.title")}
        lead={t("myAccess.lead")}
        summary={
          activeQuery.isLoading
            ? { state: "loading", label: summaryLabel }
            : activeQuery.isError || allActive.length === 0
              ? { state: "unavailable", label: summaryLabel }
              : {
                  state: "ready",
                  label: summaryLabel,
                  figure: formatCountWithMore(allActive.length, activeCanLoadMore, t),
                  unit: t("myAccess.summary.unit"),
                  segments: activeCanLoadMore
                    ? undefined
                    : [
                        {
                          tone: "ink",
                          value: noExpiryCount,
                          label: t("myAccess.summary.noExpiry"),
                        },
                        {
                          tone: "warn",
                          value: withExpiryCount,
                          label: t("myAccess.summary.withExpiry"),
                        },
                      ],
                }
        }
        tabs={
          <Tabs
            ariaLabel={t("myAccess.tabs.aria")}
            value={tab}
            onValueChange={onTabChange}
            items={[
              {
                value: "active",
                label: t("myAccess.tabs.active"),
                count: activeQuery.data && !activeCanLoadMore ? allActive.length : undefined,
              },
              {
                value: "history",
                label: t("myAccess.tabs.history"),
                count: historyQuery.data && !historyCanLoadMore ? allHistory.length : undefined,
              },
            ]}
          />
        }
      />

      {activeQueryInErrorWithData ? (
        <LostConnectionBanner
          lastDataAt={activeQuery.dataUpdatedAt}
          onRetry={() =>
            void (activeQuery.isFetchNextPageError
              ? activeQuery.fetchNextPage()
              : activeQuery.refetch())
          }
        />
      ) : historyQueryInErrorWithData ? (
        <LostConnectionBanner
          lastDataAt={historyQuery.dataUpdatedAt}
          onRetry={() =>
            void (historyQuery.isFetchNextPageError
              ? historyQuery.fetchNextPage()
              : historyQuery.refetch())
          }
        />
      ) : null}

      {tab === "active" && nowExpiringGrants.length > 0 ? (
        <Panel>
          <PanelHeader title={t("myAccess.now.title")} />
          <PanelBody>
            <div className="li" style={{ justifyContent: "space-between" }}>
              <div className="col min-w-0 gap-ui-4">
                <span className="b">{nowHeading}</span>
                <span className="mu">{nowDescription}</span>
              </div>
              <div className="d-only">
                <Button
                  variant="primary"
                  size="sm"
                  onClick={() => openExtendDialog(nowExpiringGrants)}
                >
                  {nowActionLabel}
                </Button>
              </div>
            </div>
          </PanelBody>
        </Panel>
      ) : null}

      <MyBundlesSection
        tab={tab}
        queryText={queryText}
        effectiveSettings={effectiveSettingsQuery.data}
      />

      <Panel>
        <PanelHeader tools>
          <div className="fld c fld-filter tb-q">
            <SearchIcon size={16} />
            <input
              ref={searchInputRef}
              type="search"
              value={queryText}
              aria-label={t("myAccess.searchAria")}
              placeholder={t("myAccess.searchPlaceholder")}
              onChange={(e) => onQueryChange(e.target.value || undefined)}
            />
          </div>
          {tab === "active" ? (
            <>
              <FilterSelect
                id="my-access-filter"
                label={t("myAccess.filterLabel")}
                value={filter}
                active={filter !== "all"}
                onValueChange={onFilterChange}
                options={filterOptions}
                className="tb-1"
              />
              <FiltersButton
                label={t("common.filters")}
                activeCount={filter !== "all" ? 1 : 0}
                tiers={["mobile"]}
                onClick={() => setFiltersOpen(true)}
              />
            </>
          ) : null}
          {hasActiveFilters ? (
            <Button
              variant="tertiary"
              size="sm"
              className="tb-x"
              aria-label={t("common.resetFilters")}
              onClick={resetFilters}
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
              count: formatCountWithMore(filteredActive.length, activeCanLoadMore, t),
            })}
            resetLabel={t("common.resetFilters")}
            onReset={() => {
              resetFilters();
              setFiltersOpen(false);
            }}
            canReset={hasActiveFilters}
          >
            <SelectField
              id="my-access-drawer-filter"
              label={t("myAccess.filterLabel")}
              value={filter}
              options={filterOptions}
              onValueChange={onFilterChange}
            />
          </FiltersDrawer>
        </PanelHeader>

        <PanelBody>
          {tab === "active" ? (
            activeQuery.isLoading ? (
              <SkeletonRows rows={4} />
            ) : activeQuery.isError && !activeQuery.data ? (
              <BlockErrorState
                title={t("myAccess.errorTitle")}
                description={getErrorDisplay(activeQuery.error, locale).description}
                onRetry={() => void activeQuery.refetch()}
              />
            ) : allActive.length === 0 ? (
              <EmptyState
                art="empty"
                title={t("myAccess.emptyTitle")}
                description={t("myAccess.emptyBody")}
                action={
                  <Link to={"/catalog" as "/"} className="btn p">
                    {t("myAccess.emptyAction")}
                  </Link>
                }
              />
            ) : hasActiveFilters &&
              activeCanLoadMore &&
              !activeQuery.isFetchNextPageError &&
              filteredActive.length === 0 ? (
              <p>{t("common.searchingMore")}</p>
            ) : filteredActive.length === 0 ? (
              <EmptyState
                art="search"
                title={t("kit.state.searchTitle")}
                description={t("kit.state.searchBody")}
                action={
                  <Button variant="secondary" size="sm" onClick={resetFilters}>
                    {t("common.resetFilters")}
                  </Button>
                }
              />
            ) : (
              <div className="tbl-scroll">
                <table className="tbl">
                  <thead>
                    {activeTable.getHeaderGroups().map((headerGroup) => (
                      <tr key={headerGroup.id}>
                        {headerGroup.headers.map((header) => (
                          <th
                            key={header.id}
                            className={
                              header.column.id === "actions"
                                ? "act col-fit"
                                : activeColMeta[header.column.id]?.priorityClass
                            }
                          >
                            {header.isPlaceholder ? null : (
                              <activeTable.FlexRender header={header} />
                            )}
                          </th>
                        ))}
                      </tr>
                    ))}
                  </thead>
                  <tbody>
                    {showGroupHeaders
                      ? activeGroups
                          .filter((group) => group.rows.length > 0)
                          .map((group, gIdx) => (
                            <Fragment key={group.id}>
                              <tr className="grp-row">
                                <td colSpan={activeColumns.length}>
                                  <GroupHeader
                                    title={group.title}
                                    count={group.rows.length}
                                    note={group.note}
                                    first={gIdx === 0}
                                  />
                                </td>
                              </tr>
                              {group.rows.map((grant) => {
                                const tableRow = activeRowMap.get(grant.id);
                                if (!tableRow) return null;
                                return (
                                  <tr key={tableRow.id}>
                                    {tableRow.getAllCells().map((cell) => {
                                      const meta = activeColMeta[cell.column.id];
                                      const cls =
                                        cell.column.id === "actions"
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
                                          <activeTable.FlexRender cell={cell} />
                                          {cell.column.id === "access"
                                            ? renderGrantMeta(tableRow.original, false)
                                            : null}
                                        </td>
                                      );
                                    })}
                                  </tr>
                                );
                              })}
                            </Fragment>
                          ))
                      : activeTable.getCoreRowModel().rows.map((row) => (
                          <tr key={row.id}>
                            {row.getAllCells().map((cell) => {
                              const meta = activeColMeta[cell.column.id];
                              const cls =
                                cell.column.id === "actions"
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
                                  <activeTable.FlexRender cell={cell} />
                                  {cell.column.id === "access"
                                    ? renderGrantMeta(row.original, false)
                                    : null}
                                </td>
                              );
                            })}
                          </tr>
                        ))}
                  </tbody>
                </table>
              </div>
            )
          ) : historyQuery.isLoading ? (
            <SkeletonRows rows={3} />
          ) : historyQuery.isError && !historyQuery.data ? (
            <BlockErrorState
              title={t("myAccess.errorTitle")}
              description={getErrorDisplay(historyQuery.error, locale).description}
              onRetry={() => void historyQuery.refetch()}
            />
          ) : allHistory.length === 0 ? (
            <EmptyState
              art="empty"
              title={t("myAccess.historyEmptyTitle")}
              description={t("myAccess.historyEmptyBody")}
              action={
                <Link to={"/catalog" as "/"} className="btn s">
                  {t("myAccess.emptyAction")}
                </Link>
              }
            />
          ) : hasActiveFilters &&
            historyCanLoadMore &&
            !historyQuery.isFetchNextPageError &&
            filteredHistory.length === 0 ? (
            <p>{t("common.searchingMore")}</p>
          ) : filteredHistory.length === 0 ? (
            <EmptyState
              art="search"
              title={t("kit.state.searchTitle")}
              description={t("kit.state.searchBody")}
              action={
                <Button variant="secondary" size="sm" onClick={resetFilters}>
                  {t("common.resetFilters")}
                </Button>
              }
            />
          ) : (
            <div className="tbl-scroll">
              <table className="tbl">
                <thead>
                  {historyTable.getHeaderGroups().map((headerGroup) => (
                    <tr key={headerGroup.id}>
                      {headerGroup.headers.map((header) => (
                        <th
                          key={header.id}
                          className={
                            header.column.id === "actions"
                              ? "act col-fit"
                              : historyColMeta[header.column.id]?.priorityClass
                          }
                        >
                          {header.isPlaceholder ? null : (
                            <historyTable.FlexRender header={header} />
                          )}
                        </th>
                      ))}
                    </tr>
                  ))}
                </thead>
                <tbody>
                  {historyTable.getCoreRowModel().rows.map((row) => (
                    <tr key={row.id}>
                      {row.getAllCells().map((cell) => {
                        const meta = historyColMeta[cell.column.id];
                        const cls =
                          cell.column.id === "actions"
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
                            <historyTable.FlexRender cell={cell} />
                            {cell.column.id === "access"
                              ? renderGrantMeta(row.original, true)
                              : null}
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

        {tab === "active" && (allActive.length > 0 || activeCanLoadMore) ? (
          <PanelFooter
            count={t("myAccess.footerCount", {
              shown: filteredActive.length,
              total: formatCountWithMore(allActive.length, activeCanLoadMore, t),
            })}
            note={
              activeQuery.isFetchNextPageError ? (
                <span className="err-tx">
                  {getErrorDisplay(activeQuery.error, locale).description}
                </span>
              ) : hasActiveFilters && activeCanLoadMore ? (
                t("common.searchingMore")
              ) : (
                t("myAccess.footerNote")
              )
            }
            actions={
              activeCanLoadMore ? (
                <ShowMoreButton
                  hasMore={activeCanLoadMore}
                  isFetchingNextPage={activeQuery.isFetchingNextPage}
                  isFetchNextPageError={activeQuery.isFetchNextPageError}
                  onLoadMore={() => void activeQuery.fetchNextPage()}
                />
              ) : undefined
            }
          />
        ) : tab === "history" && (allHistory.length > 0 || historyCanLoadMore) ? (
          <PanelFooter
            count={t("myAccess.footerCount", {
              shown: filteredHistory.length,
              total: formatCountWithMore(allHistory.length, historyCanLoadMore, t),
            })}
            note={
              historyQuery.isFetchNextPageError ? (
                <span className="err-tx">
                  {getErrorDisplay(historyQuery.error, locale).description}
                </span>
              ) : hasActiveFilters && historyCanLoadMore ? (
                t("common.searchingMore")
              ) : (
                t("myAccess.historyFooterNote")
              )
            }
            actions={
              historyCanLoadMore ? (
                <ShowMoreButton
                  hasMore={historyCanLoadMore}
                  isFetchingNextPage={historyQuery.isFetchingNextPage}
                  isFetchNextPageError={historyQuery.isFetchNextPageError}
                  onLoadMore={() => void historyQuery.fetchNextPage()}
                />
              ) : undefined
            }
          />
        ) : null}
      </Panel>

      {tab === "active" && nowExpiringGrants.length > 0 ? (
        <div className="m-bar">
          <Button variant="primary" size="lg" onClick={() => openExtendDialog(nowExpiringGrants)}>
            {nowActionLabel}
          </Button>
        </div>
      ) : null}

      <ExtendGrantDialog
        open={extendDialogOpen}
        grants={extendTargetGrants}
        serverTimeMs={serverTimeMs}
        currentUserId={me?.person.id}
        effectiveSettings={effectiveSettingsQuery.data}
        onOpenChange={handleExtendOpenChange}
      />

      {levelTarget ? (
        <ChangeGrantLevelDialog
          key={levelTarget.id}
          grant={levelTarget}
          onClose={() => setLevelTarget(null)}
        />
      ) : null}

      {tab === "active" && sshSystem ? (
        <SshCertificateDialog
          system={sshSystem}
          grants={sortedActive.filter(
            (grant) =>
              grant.system.code === sshSystem.code && isEligibleSshGrant(grant, serverTimeMs),
          )}
          loadingGrants={activeCanLoadMore}
          grantsError={activeQuery.isFetchNextPageError ? activeQuery.error : undefined}
          onRetryGrants={() => void activeQuery.fetchNextPage()}
          onClose={() => setSshSystem(null)}
        />
      ) : null}

      {vpnGrantId !== null && me ? (
        <VpnProfileDialog
          key={`${me.person.id}:${vpnGrantId}`}
          grantId={vpnGrantId}
          personId={me.person.id}
          onClose={closeVpnProfile}
        />
      ) : null}

      {dbDialog?.kind === "connection" &&
      tab === "active" &&
      connectionDialogGrant?.status === "active" &&
      connectionDialogGrant.databaseConnection ? (
        <DatabaseConnectionDialog
          key={`connection:${connectionDialogGrant.id}`}
          connection={connectionDialogGrant.databaseConnection}
          resourceName={connectionDialogGrant.entitlement.name}
          selectedDatabase={connectionDatabase[connectionDialogGrant.id]}
          onDatabaseChange={(database) =>
            setConnectionDatabase((all) => ({
              ...all,
              [connectionDialogGrant.id]: database,
            }))
          }
          onGetPassword={
            me
              ? () =>
                  setDbDialog({
                    kind: "password",
                    grantId: connectionDialogGrant.id,
                    personId: me.person.id,
                  })
              : undefined
          }
          onClose={() => setDbDialog(null)}
        />
      ) : null}

      {dbDialog?.kind === "password" && me && dbDialog.personId === me.person.id ? (
        <DatabasePasswordDialog
          key={`${dbDialog.personId}:${dbDialog.grantId}`}
          grantId={dbDialog.grantId}
          personId={dbDialog.personId}
          canOrder={passwordAuth?.method === "password" && passwordAuth.canOrder}
          popupClassName={DATABASE_DIALOG_POPUP_CLASS}
          finalFocus={false}
          onClose={() => setDbDialog(null)}
        />
      ) : null}

      <GiveUpGrantDialog
        grant={giveUpGrant}
        onOpenChange={(next) => {
          if (!next) setGiveUpGrant(null);
        }}
      />
    </div>
  );
}
