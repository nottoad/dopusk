import type {
  ConnectorErrorReason,
  OffboardingProgress,
  PersonCard,
  ReconcileMode,
  RequestOffboarding,
} from "@dopusk/contract";
import { formatDateTime, type Locale, selectPlural, type TranslationKey } from "@dopusk/i18n";
import { getReasonText } from "@dopusk/i18n/client";
import {
  Button,
  EmptyState,
  GroupHeader,
  Panel,
  PanelBody,
  PanelFooter,
  PanelHeader,
  StatusBadge,
  SystemMark,
  useToast,
} from "@dopusk/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type ReactNode, useState } from "react";
import { getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import { SpaHrefLink } from "../../lib/SpaHrefLink";
import {
  grantKeys,
  meQueryOptions,
  peopleKeys,
  retryOffboardMutationOptions,
} from "../../services";
import { ResourceLink, SystemLink } from "../links";
import { summarizeOffboarding } from "./offboardingHelpers";

export type OffboardingStepAccount =
  | OffboardingProgress["accounts"][number]
  | RequestOffboarding["accounts"][number];

export type OffboardingStepGrant =
  | OffboardingProgress["grants"][number]
  | RequestOffboarding["grants"][number];

function getConnectorActionText(reason: ConnectorErrorReason, locale: Locale): string | undefined {
  if (reason === "protected_account") return undefined;
  const actionKey = `reason.connector.${reason}.action` as TranslationKey;
  const action = getReasonText(locale, "connector", `${reason}.action` as ConnectorErrorReason);
  return action !== actionKey ? action : undefined;
}

function StepAdminGuidance({
  reason,
  actionText,
  openSystemsLabel,
  openCatalogLabel,
}: {
  reason: ConnectorErrorReason;
  actionText?: string;
  openSystemsLabel: string;
  openCatalogLabel: string;
}) {
  const showCatalogLink = reason === "group_missing" || reason === "role_missing";
  const showSystemsLink =
    reason === "account_missing" ||
    reason === "system_denied" ||
    reason === "system_unavailable" ||
    reason === "mail_not_configured";
  if (!actionText && !showCatalogLink && !showSystemsLink) return null;

  return (
    <div className="row gap-ui-8 flex-wrap">
      {actionText ? <span className="sm mu">{actionText}</span> : null}
      {showCatalogLink ? (
        <Link to="/catalog" search={{ tab: "manage" }} className="sm">
          {openCatalogLabel}
        </Link>
      ) : showSystemsLink ? (
        <Link to="/admin/systems" className="sm">
          {openSystemsLabel}
        </Link>
      ) : null}
    </div>
  );
}

function SidebarRequestLink({ requestId }: { requestId: number }) {
  return (
    <SpaHrefLink href={`/requests/${requestId}`} className="nom">
      {"№\u00a0"}
      <span className="mono">{String(requestId).padStart(4, "0")}</span>
    </SpaHrefLink>
  );
}

export function OffboardingSidebarPanel({
  card,
  offboarding,
}: {
  card: PersonCard;
  offboarding: OffboardingProgress;
}) {
  const { t, locale } = useI18n();
  const summary = summarizeOffboarding(offboarding);

  const statusBadge =
    summary.failedCount > 0
      ? { label: t("offboarding.status.failed"), tone: "err" as const, shape: "cross" as const }
      : summary.isInProgress
        ? {
            label: t("offboarding.status.inProgress"),
            tone: "now" as const,
            shape: "progress" as const,
          }
        : {
            label: t("offboarding.status.completed"),
            tone: "default" as const,
            shape: "check" as const,
          };

  return (
    <Panel>
      <PanelHeader title={t("offboarding.sidebar.title")} />
      <PanelBody pad>
        <dl className="dl">
          <div>
            <dt>{t("offboarding.sidebar.status")}</dt>
            <dd>
              <StatusBadge
                label={statusBadge.label}
                tone={statusBadge.tone}
                shape={statusBadge.shape}
              />
            </dd>
          </div>
          <div>
            <dt>{t("offboarding.sidebar.startedAt")}</dt>
            <dd className="mono">{formatDateTime(offboarding.startedAt, locale)}</dd>
          </div>
          {offboarding.closedAt ? (
            <div>
              <dt>{t("offboarding.sidebar.closedAt")}</dt>
              <dd className="mono">{formatDateTime(offboarding.closedAt, locale)}</dd>
            </div>
          ) : null}
          {card.authUser ? (
            <div>
              <dt>{t("offboarding.sidebar.signIn")}</dt>
              <dd>
                {card.authUser.banned ? (
                  <StatusBadge label={t("people.signInBlocked")} tone="err" shape="cross" />
                ) : (
                  <StatusBadge label={t("status.active")} tone="default" shape="check" />
                )}
              </dd>
            </div>
          ) : null}
          <div>
            <dt>{t("offboarding.sidebar.request")}</dt>
            <dd>
              <SidebarRequestLink requestId={offboarding.requestId} />
            </dd>
          </div>
        </dl>
      </PanelBody>
    </Panel>
  );
}

export function OffboardingNowBannerPanel({
  card,
  onOpenOffboardingTab,
}: {
  card: PersonCard;
  onOpenOffboardingTab: () => void;
}) {
  const { t, locale } = useI18n();
  const offboarding = card.offboarding;
  if (!offboarding) return null;

  const summary = summarizeOffboarding(offboarding);
  if (!summary.isInProgress && summary.failedCount === 0) {
    return null;
  }

  return (
    <Panel>
      <PanelHeader
        title={t("offboarding.nowTitle")}
        subtitle={
          summary.totalSteps > 0
            ? t("offboarding.now.progressSubtitle", {
                done: summary.doneSteps,
                total: summary.totalSteps,
              })
            : undefined
        }
      />
      <PanelBody>
        <div className="li justify-between flex-wrap">
          <div className="col w-full sm:w-auto sm:flex-1 min-w-0 gap-ui-4">
            <div className="row gap-ui-8 flex-wrap">
              {summary.failedCount > 0 ? (
                <StatusBadge
                  label={selectPlural(summary.failedCount, locale, {
                    one: t("offboarding.now.failedOne", { count: summary.failedCount }),
                    few: t("offboarding.now.failedFew", { count: summary.failedCount }),
                    other: t("offboarding.now.failedOther", { count: summary.failedCount }),
                  })}
                  tone="err"
                  shape="cross"
                />
              ) : (
                <StatusBadge
                  label={t("offboarding.now.inProgressTitle")}
                  tone="now"
                  shape="progress"
                />
              )}
            </div>
            <span className="sm mu">
              {summary.failedCount > 0
                ? t("offboarding.now.failedBody")
                : t("offboarding.now.inProgressBody")}
            </span>
          </div>
          <Button variant="secondary" size="sm" onClick={onOpenOffboardingTab}>
            {t("offboarding.now.openSteps")}
          </Button>
        </div>
      </PanelBody>
    </Panel>
  );
}

export interface OffboardingProgressViewProps {
  card: PersonCard;
  canStartOffboard: boolean;
  onOpenOffboardDialog: () => void;
  canReactivate?: boolean;
  onOpenReactivateDialog?: () => void;
}

export function OffboardingProgressView({
  card,
  canStartOffboard,
  onOpenOffboardDialog,
  canReactivate = false,
  onOpenReactivateDialog,
}: OffboardingProgressViewProps) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const queryClient = useQueryClient();
  const retryMutation = useMutation(retryOffboardMutationOptions());
  const [retryError, setRetryError] = useState<string | null>(null);

  const { person, offboarding } = card;

  const handleRetryFailed = async () => {
    setRetryError(null);
    try {
      const res = await retryMutation.mutateAsync(person.id);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: peopleKeys.detail(person.id) }),
        queryClient.invalidateQueries({ queryKey: grantKeys.all }),
      ]);
      toast.showSuccess(t("offboarding.toastRetryStarted", { count: res.tasks.length }));
    } catch (err) {
      setRetryError(getErrorDisplay(err, locale).description);
    }
  };

  if (!offboarding) {
    if (person.status === "disabled") {
      return (
        <Panel>
          <PanelHeader title={t("offboarding.nowTitle")} />
          <PanelBody pad>
            <div className="col gap-ui-8">
              <div className="row gap-ui-8 flex-wrap">
                <StatusBadge label={t("people.statusDisabled")} tone="muted" shape="cross" />
                <span className="b">
                  {person.disabledAt
                    ? t("offboarding.now.completedTitle", {
                        date: formatDateTime(person.disabledAt, locale),
                      })
                    : t("offboarding.now.completedTitleNoDate")}
                </span>
              </div>
              <p className="mu">{t("offboarding.now.completedBody")}</p>
            </div>
          </PanelBody>
          {canReactivate && onOpenReactivateDialog ? (
            <PanelFooter
              note={t("offboarding.reactivateHint")}
              actions={
                <Button variant="secondary" size="sm" onClick={onOpenReactivateDialog}>
                  {t("people.admin.reactivate.action")}
                </Button>
              }
            />
          ) : null}
        </Panel>
      );
    }

    return (
      <Panel>
        <PanelHeader title={t("people.tab.offboarding")} />
        <PanelBody>
          <EmptyState
            variant="inline"
            title={t("offboarding.notStartedTitle")}
            description={t("offboarding.notStartedBody")}
            action={
              canStartOffboard ? (
                <Button variant="danger" size="sm" onClick={onOpenOffboardDialog}>
                  {t("offboarding.action.start")}
                </Button>
              ) : undefined
            }
          />
        </PanelBody>
      </Panel>
    );
  }

  const summary = summarizeOffboarding(offboarding);
  const completedAt = offboarding.closedAt ?? person.disabledAt;
  const retryButtonLabel =
    summary.failedCount === 1
      ? t("common.retry")
      : t("offboarding.action.retryFailedCount", { count: summary.failedCount });

  let nowContent: ReactNode;
  if (summary.failedCount > 0) {
    nowContent = (
      <div className="li justify-between flex-wrap">
        <div className="col w-full sm:w-auto sm:flex-1 min-w-0 gap-ui-4">
          <div className="row gap-ui-8 flex-wrap">
            <StatusBadge label={t("offboarding.step.failed")} tone="err" shape="cross" />
            <span className="b">
              {selectPlural(summary.failedCount, locale, {
                one: t("offboarding.now.failedOne", { count: summary.failedCount }),
                few: t("offboarding.now.failedFew", { count: summary.failedCount }),
                other: t("offboarding.now.failedOther", { count: summary.failedCount }),
              })}
            </span>
          </div>
          <span className="sm mu">{t("offboarding.now.failedBody")}</span>
          {retryError ? <span className="hint err-tx">{retryError}</span> : null}
        </div>
        <Button
          variant="primary"
          size="sm"
          busy={retryMutation.isPending}
          busyLabel={t("common.sending")}
          onClick={() => void handleRetryFailed()}
        >
          {retryButtonLabel}
        </Button>
      </div>
    );
  } else if (summary.isInProgress) {
    nowContent = (
      <div className="li justify-between flex-wrap">
        <div className="col w-full sm:w-auto sm:flex-1 min-w-0 gap-ui-4">
          <div className="row gap-ui-8 flex-wrap">
            <StatusBadge label={t("offboarding.status.inProgress")} tone="now" shape="progress" />
            <span className="b">{t("offboarding.now.inProgressTitle")}</span>
          </div>
          <span className="sm mu">{t("offboarding.now.inProgressBody")}</span>
        </div>
      </div>
    );
  } else {
    nowContent = (
      <div className="li justify-between flex-wrap">
        <div className="col w-full sm:w-auto sm:flex-1 min-w-0 gap-ui-4">
          <div className="row gap-ui-8 flex-wrap">
            <StatusBadge label={t("people.statusDisabled")} tone="muted" shape="cross" />
            <span className="b">
              {completedAt
                ? t("offboarding.now.completedTitle", {
                    date: formatDateTime(completedAt, locale),
                  })
                : t("offboarding.now.completedTitleNoDate")}
            </span>
          </div>
          <span className="sm mu">{t("offboarding.now.completedBody")}</span>
        </div>
      </div>
    );
  }

  return (
    <>
      <Panel>
        <PanelHeader
          title={t("offboarding.nowTitle")}
          subtitle={
            summary.totalSteps > 0
              ? t("offboarding.now.progressSubtitle", {
                  done: summary.doneSteps,
                  total: summary.totalSteps,
                })
              : undefined
          }
        />
        <PanelBody>{nowContent}</PanelBody>
        {person.status === "disabled" && canReactivate && onOpenReactivateDialog ? (
          <PanelFooter
            note={t("offboarding.reactivateHint")}
            actions={
              <Button variant="secondary" size="sm" onClick={onOpenReactivateDialog}>
                {t("people.admin.reactivate.action")}
              </Button>
            }
          />
        ) : null}
      </Panel>

      <OffboardingStepsPanel
        accounts={offboarding.accounts}
        grants={offboarding.grants}
        isInProgress={summary.isInProgress}
        isAdmin
        canRetry
        retryBusy={retryMutation.isPending}
        onRetry={() => void handleRetryFailed()}
      />
    </>
  );
}

export interface OffboardingStepsPanelProps {
  accounts: readonly OffboardingStepAccount[];
  grants: readonly OffboardingStepGrant[];
  isInProgress: boolean;
  isAdmin: boolean;
  canRetry: boolean;
  retryBusy?: boolean;
  onRetry?: () => void;
  systemCeilings?: ReadonlyMap<string, ReconcileMode>;
  emptyTitle?: string;
  emptyDescription?: string;
  footerNote?: string;
}

export function OffboardingStepsPanel({
  accounts,
  grants,
  isInProgress,
  isAdmin,
  canRetry,
  retryBusy = false,
  onRetry,
  systemCeilings,
  emptyTitle,
  emptyDescription,
  footerNote,
}: OffboardingStepsPanelProps) {
  const { t, locale } = useI18n();
  const { data: me } = useQuery(meQueryOptions());
  const viewer = { me };

  return (
    <Panel>
      <PanelHeader
        title={t("offboarding.stepsTitle")}
        subtitle={isInProgress ? t("offboarding.stepsAutoUpdate") : undefined}
      />
      <PanelBody>
        {accounts.length === 0 && grants.length === 0 ? (
          <EmptyState
            variant="inline"
            title={emptyTitle ?? t("offboarding.stepsEmptyTitle")}
            description={emptyDescription ?? t("offboarding.stepsEmptyBody")}
          />
        ) : (
          <div>
            {accounts.length > 0 ? (
              <>
                <GroupHeader title={t("offboarding.groupAccounts")} count={accounts.length} first />
                {accounts.map((account, index) => {
                  const isFailed = account.status === "failed";
                  const isDone = account.status === "done";
                  const badge = isFailed
                    ? {
                        label: t("offboarding.step.failed"),
                        tone: "err" as const,
                        shape: "cross" as const,
                      }
                    : isDone
                      ? {
                          label: t("offboarding.step.disabled"),
                          tone: "default" as const,
                          shape: "check" as const,
                        }
                      : {
                          label: t("offboarding.step.inProgress"),
                          tone: "now" as const,
                          shape: "progress" as const,
                        };
                  const subtitle = account.login
                    ? `${t("offboarding.step.accountRole")} · ${account.login}`
                    : t("offboarding.step.accountRole");
                  const removedMemberships = account.removedMemberships ?? [];
                  const removedCount = removedMemberships.length;
                  const remainingMemberships = account.remainingMemberships ?? [];
                  const removedLabel =
                    removedCount > 0
                      ? selectPlural(removedCount, locale, {
                          one: t("offboarding.step.membershipsRemovedOne", {
                            count: removedCount,
                          }),
                          few: t("offboarding.step.membershipsRemovedFew", {
                            count: removedCount,
                          }),
                          other: t("offboarding.step.membershipsRemovedOther", {
                            count: removedCount,
                          }),
                        })
                      : undefined;
                  const remainingLabel =
                    remainingMemberships.length > 0
                      ? selectPlural(remainingMemberships.length, locale, {
                          one: t("offboarding.step.membershipsRemainingOne", {
                            count: remainingMemberships.length,
                          }),
                          few: t("offboarding.step.membershipsRemainingFew", {
                            count: remainingMemberships.length,
                          }),
                          other: t("offboarding.step.membershipsRemainingOther", {
                            count: remainingMemberships.length,
                          }),
                        })
                      : undefined;
                  const removedDirectRoles = account.removedDirectRoles ?? [];
                  const removedRoleCount = removedDirectRoles.length;
                  const remainingRoles = account.remainingDirectRoles ?? [];
                  const removedRolesLabel =
                    removedRoleCount > 0
                      ? selectPlural(removedRoleCount, locale, {
                          one: t("offboarding.step.rolesRemovedOne", { count: removedRoleCount }),
                          few: t("offboarding.step.rolesRemovedFew", { count: removedRoleCount }),
                          other: t("offboarding.step.rolesRemovedOther", {
                            count: removedRoleCount,
                          }),
                        })
                      : undefined;
                  const remainingRolesLabel =
                    remainingRoles.length > 0
                      ? selectPlural(remainingRoles.length, locale, {
                          one: t("offboarding.step.rolesRemainingOne", {
                            count: remainingRoles.length,
                          }),
                          few: t("offboarding.step.rolesRemainingFew", {
                            count: remainingRoles.length,
                          }),
                          other: t("offboarding.step.rolesRemainingOther", {
                            count: remainingRoles.length,
                          }),
                        })
                      : undefined;
                  const accessSummary = [
                    removedLabel,
                    remainingLabel,
                    removedRolesLabel,
                    remainingRolesLabel,
                  ]
                    .filter((part): part is string => part !== undefined)
                    .join(" · ");
                  const accountError: ConnectorErrorReason = account.error ?? "unknown";
                  const accountAction = isFailed
                    ? getConnectorActionText(accountError, locale)
                    : undefined;
                  const isObserve = systemCeilings?.get(account.system.code) === "observe";

                  return (
                    <div
                      key={`account-${account.accountId ?? `${account.system.code}-${index}`}`}
                      className="li justify-between flex-wrap"
                    >
                      <div className="row w-full sm:w-auto sm:flex-1 min-w-0 gap-ui-12">
                        <SystemMark
                          name={account.system.name}
                          code={account.system.code}
                          mark={account.system.mark}
                          iconAt={account.system.iconAt}
                          size={32}
                        />
                        <div className="col flex-1 min-w-0 gap-ui-4">
                          <SystemLink system={account.system} viewer={viewer} className="b" />
                          <span className="sm mu cut" title={subtitle}>
                            {subtitle}
                          </span>
                          {accessSummary ? <span className="sm mu">{accessSummary}</span> : null}
                          {removedMemberships.length > 0 ? (
                            <div className="col gap-ui-4">
                              <span className="sm mu">
                                {t("offboarding.step.removedMembershipsList")}
                              </span>
                              <ul className="offboarding-removed-list">
                                {removedMemberships.map((item) => (
                                  <li key={item} className="offboarding-removed-item mono sm">
                                    {item}
                                  </li>
                                ))}
                              </ul>
                            </div>
                          ) : null}
                          {removedDirectRoles.length > 0 ? (
                            <div className="col gap-ui-4">
                              <span className="sm mu">
                                {t("offboarding.step.removedRolesList")}
                              </span>
                              <ul className="offboarding-removed-list">
                                {removedDirectRoles.map((role) => (
                                  <li key={role} className="offboarding-removed-item mono sm">
                                    {role}
                                  </li>
                                ))}
                              </ul>
                            </div>
                          ) : null}
                          {remainingMemberships.length > 0 || remainingRoles.length > 0 ? (
                            <div className="col gap-ui-4">
                              {remainingMemberships.map((item) => (
                                <span key={item.object} className="hint err-tx">
                                  {t("offboarding.step.remainingItem", {
                                    object: item.name ?? item.object,
                                    reason: getReasonText(locale, "connector", item.reason),
                                  })}
                                </span>
                              ))}
                              {remainingRoles.map((item) => (
                                <span key={item.role} className="hint err-tx">
                                  {t("offboarding.step.remainingRoleItem", {
                                    role: item.role,
                                    reason: getReasonText(locale, "connector", item.reason),
                                  })}
                                </span>
                              ))}
                            </div>
                          ) : isFailed ? (
                            <span className="hint err-tx">
                              {getReasonText(locale, "connector", accountError)}
                            </span>
                          ) : null}
                          {isFailed && isAdmin ? (
                            <StepAdminGuidance
                              reason={accountError}
                              actionText={accountAction}
                              openSystemsLabel={t("requests.openSystemsAdmin")}
                              openCatalogLabel={t("requests.openCatalogAdmin")}
                            />
                          ) : null}
                          {isFailed && isAdmin && isObserve ? (
                            <span className="sm mu">
                              {t("offboarding.step.observeCeilingNote")}
                            </span>
                          ) : null}
                        </div>
                      </div>
                      <div className="row shrink-0 gap-ui-8">
                        <StatusBadge label={badge.label} tone={badge.tone} shape={badge.shape} />
                        {isFailed && isAdmin && canRetry && onRetry ? (
                          <Button
                            variant="secondary"
                            size="sm"
                            busy={retryBusy}
                            busyLabel={t("common.sending")}
                            onClick={onRetry}
                          >
                            {t("common.retry")}
                          </Button>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </>
            ) : null}

            {grants.length > 0 ? (
              <>
                <GroupHeader
                  title={t("offboarding.groupAccess")}
                  count={grants.length}
                  first={accounts.length === 0}
                />
                {grants.map((grant) => {
                  const isFailed = grant.status === "failed";
                  const isRevoked = grant.status === "revoked";
                  const isUnknown = grant.status === "unknown";
                  const badge = isFailed
                    ? {
                        label: t("offboarding.step.failed"),
                        tone: "err" as const,
                        shape: "cross" as const,
                      }
                    : isRevoked
                      ? {
                          label: t("offboarding.step.revoked"),
                          tone: "default" as const,
                          shape: "check" as const,
                        }
                      : isUnknown
                        ? {
                            label: t("offboarding.step.unknown"),
                            tone: "muted" as const,
                            shape: "circle" as const,
                          }
                        : {
                            label: t("offboarding.step.inProgress"),
                            tone: "now" as const,
                            shape: "progress" as const,
                          };
                  const errorDetail = "errorDetail" in grant ? grant.errorDetail : undefined;
                  const reasonCode: ConnectorErrorReason = grant.error ?? "unknown";
                  const baseReason = getReasonText(locale, "connector", reasonCode);
                  const readOnlyReason =
                    errorDetail?.code === "vpn_endpoint_read_only"
                      ? getReasonText(locale, "checkWarning", "vpn_endpoint_read_only")
                      : undefined;
                  const failureText =
                    readOnlyReason !== undefined
                      ? errorDetail?.source === "snapshot"
                        ? `${baseReason} · ${t("offboarding.step.vpnReadOnlySnapshot", { reason: readOnlyReason })}`
                        : `${baseReason} · ${readOnlyReason}`
                      : baseReason;
                  const grantAction =
                    errorDetail?.code === "vpn_endpoint_read_only"
                      ? t("offboarding.step.vpnReadOnlyAction")
                      : reasonCode === "system_denied"
                        ? t("offboarding.step.systemDeniedNoDetailAction")
                        : getConnectorActionText(reasonCode, locale);
                  const isObserve = systemCeilings?.get(grant.system.code) === "observe";

                  return (
                    <div key={`grant-${grant.grantId}`} className="li justify-between flex-wrap">
                      <div className="row w-full sm:w-auto sm:flex-1 min-w-0 gap-ui-12">
                        <SystemMark
                          name={grant.system.name}
                          code={grant.system.code}
                          mark={grant.system.mark}
                          iconAt={grant.system.iconAt}
                          size={32}
                        />
                        <div className="col flex-1 min-w-0 gap-ui-4">
                          <ResourceLink
                            resource={{ id: grant.entitlementId, name: grant.entitlementName }}
                            viewer={viewer}
                            className="b"
                          />
                          <SystemLink system={grant.system} viewer={viewer} className="sm mu" />
                          {isUnknown ? (
                            <span className="sm mu">{t("offboarding.step.unknownHistory")}</span>
                          ) : null}
                          {isFailed ? (
                            <>
                              <span className="hint err-tx">{failureText}</span>
                              {isAdmin ? (
                                <StepAdminGuidance
                                  reason={reasonCode}
                                  actionText={grantAction}
                                  openSystemsLabel={t("requests.openSystemsAdmin")}
                                  openCatalogLabel={t("requests.openCatalogAdmin")}
                                />
                              ) : null}
                              {isAdmin && isObserve ? (
                                <span className="sm mu">
                                  {t("offboarding.step.observeCeilingNote")}
                                </span>
                              ) : null}
                            </>
                          ) : null}
                        </div>
                      </div>
                      <div className="row shrink-0 gap-ui-8">
                        <StatusBadge label={badge.label} tone={badge.tone} shape={badge.shape} />
                        {isFailed && isAdmin && canRetry && onRetry ? (
                          <Button
                            variant="secondary"
                            size="sm"
                            busy={retryBusy}
                            busyLabel={t("common.sending")}
                            onClick={onRetry}
                          >
                            {t("common.retry")}
                          </Button>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </>
            ) : null}
          </div>
        )}
      </PanelBody>
      <PanelFooter note={footerNote ?? t("offboarding.stepsFooter")} />
    </Panel>
  );
}
