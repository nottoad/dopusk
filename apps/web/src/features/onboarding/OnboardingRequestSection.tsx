import type { ConnectorErrorReason, PersonStatus, RequestDetail } from "@dopusk/contract";
import {
  formatDateTime,
  type Locale,
  selectPlural,
  type TranslationKey,
  type TranslationParams,
} from "@dopusk/i18n";
import { getReasonText } from "@dopusk/i18n/client";
import {
  Button,
  Panel,
  PanelBody,
  PanelFooter,
  PanelHeader,
  type ProgressStep,
  ProgressSteps,
  StatusBadge,
  type StatusShape,
  type StatusTone,
  SystemMark,
  useToast,
} from "@dopusk/ui";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import { resendInviteMutationOptions, retryOnboardingAccountMutationOptions } from "../../services";
import { getConnectorReasonDetail } from "../requests/requestFormatters";
import { useJobPoll } from "../tasks/useJobPoll";

type TranslatorFn = (key: TranslationKey, params?: TranslationParams) => string;

export function getOnboardingBeneficiaryStatusBadge(
  status: PersonStatus,
  t: TranslatorFn,
): { label: string; tone: StatusTone; shape: StatusShape } {
  switch (status) {
    case "pending":
      return { label: t("onboarding.personStatusPending"), tone: "now", shape: "clock" };
    case "active":
      return { label: t("onboarding.personStatusActive"), tone: "default", shape: "check" };
    case "disabled":
      return { label: t("onboarding.personStatusDisabled"), tone: "muted", shape: "cross" };
  }
}

export function getOnboardingPageLead(
  detail: RequestDetail,
  locale: Locale,
  t: TranslatorFn,
): string | undefined {
  if (detail.kind !== "onboarding") return undefined;
  if (detail.accountStep?.status === "failed") {
    return t("onboarding.accountFailedSummary");
  }
  if (
    detail.status === "completed" &&
    detail.accountStep?.status === "created" &&
    detail.items.length > 0 &&
    detail.items.every((item) => item.status === "provisioned")
  ) {
    const key = selectPlural(detail.items.length, locale, {
      one: "onboarding.allGrantedSummaryOne",
      few: "onboarding.allGrantedSummaryFew",
      other: "onboarding.allGrantedSummaryOther",
    }) as TranslationKey;
    return t(key, { count: detail.items.length });
  }
  return undefined;
}

export interface OnboardingAccountSectionProps {
  detail: RequestDetail;
  isAdmin: boolean;
  isRequester: boolean;
  onUpdated: () => void;
}

export function OnboardingNowAccountRow({
  detail,
  isAdmin,
  isRequester,
  onUpdated,
}: OnboardingAccountSectionProps) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const retryAccountMutation = useMutation(retryOnboardingAccountMutationOptions());
  const [retryTaskId, setRetryTaskId] = useState<number | null>(null);
  const [retryError, setRetryError] = useState<string | null>(null);

  const retryPoll = useJobPoll({
    taskId: retryTaskId,
    onSuccess: () => {
      setRetryTaskId(null);
      setRetryError(null);
      onUpdated();
      toast.showSuccess(t("onboarding.toastAccountCreated"));
    },
    onError: (task, err) => {
      setRetryTaskId(null);
      const reason = task?.error
        ? getReasonText(locale, "connector", task.error)
        : err
          ? getErrorDisplay(err, locale).description
          : getReasonText(locale, "connector", "unknown");
      setRetryError(reason);
      onUpdated();
    },
  });

  if (detail.kind !== "onboarding" || !detail.accountStep) {
    return null;
  }

  const accountStep = detail.accountStep;
  const hasPendingItems = detail.items.some((item) => item.status === "pending");

  if (accountStep.status === "failed") {
    const reasonCode: ConnectorErrorReason = accountStep.error ?? "unknown";
    const { short: reasonText, action } = getConnectorReasonDetail(reasonCode, locale, isAdmin);
    // Only the timeout has a fact sentence of its own; other codes carry an action for admins.
    const hint = reasonCode === "system_unavailable" ? t("onboarding.accountFailedHint") : action;

    return (
      <div className="li flex-wrap">
        <SystemMark name="Keycloak" code="keycloak" mark={0} size={32} />
        <div className="col flex-1 min-w-0 gap-ui-4">
          <div className="row gap-ui-8 flex-wrap">
            <span className="b">
              {t("onboarding.accountNotCreatedWithReason", { reason: reasonText })}
            </span>
            <StatusBadge label={t("onboarding.statusNotCreated")} tone="err" shape="cross" />
          </div>
          {hint ? <span className="sm mu">{hint}</span> : null}
          {retryError ? (
            <span className="sm hint err-tx" role="alert">
              {retryError}
            </span>
          ) : null}
        </div>
        {isAdmin ? (
          <div className="acts">
            {retryPoll.isPolling ? (
              <StatusBadge label={t("onboarding.statusCreating")} tone="now" shape="progress" />
            ) : (
              <Button
                variant="primary"
                size="sm"
                busy={retryAccountMutation.isPending}
                busyLabel={t("common.sending")}
                onClick={() => {
                  setRetryError(null);
                  retryAccountMutation.mutate(detail.id, {
                    onSuccess: (accepted) => {
                      setRetryTaskId(accepted.taskId);
                    },
                    onError: (err) => {
                      setRetryError(getErrorDisplay(err, locale).description);
                    },
                  });
                }}
              >
                {t("onboarding.retryCreation")}
              </Button>
            )}
          </div>
        ) : null}
      </div>
    );
  }

  if (accountStep.status === "creating") {
    return (
      <div className="li flex-wrap">
        <SystemMark name="Keycloak" code="keycloak" mark={0} size={32} />
        <div className="col flex-1 min-w-0 gap-ui-4">
          <span className="b">{t("requests.nowOnboardingAccountCreating")}</span>
          <span className="sm mu">{t("requests.nowGrantingHint")}</span>
        </div>
        <StatusBadge label={t("onboarding.statusCreating")} tone="now" shape="progress" />
      </div>
    );
  }

  if (accountStep.status === "awaiting_approval" && isRequester && hasPendingItems) {
    return (
      <div className="li flex-wrap">
        <SystemMark name="Keycloak" code="keycloak" mark={0} size={32} />
        <div className="col flex-1 min-w-0 gap-ui-4">
          <span className="b">{t("onboarding.stepAccount")}</span>
          <span className="sm mu">{t("onboarding.approverSelfSubmitNote")}</span>
        </div>
        <StatusBadge label={t("onboarding.statusAwaitingApproval")} tone="default" shape="clock" />
      </div>
    );
  }

  return null;
}

export function OnboardingStepsPanel({
  detail,
  isAdmin,
  onUpdated,
}: Omit<OnboardingAccountSectionProps, "isRequester">) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const resendMutation = useMutation(resendInviteMutationOptions());
  const [resendTaskId, setResendTaskId] = useState<number | null>(null);
  const [resendError, setResendError] = useState<string | null>(null);

  const resendPoll = useJobPoll({
    taskId: resendTaskId,
    onSuccess: () => {
      setResendTaskId(null);
      setResendError(null);
      onUpdated();
      toast.showSuccess(t("onboarding.toastEmailSent"));
    },
    onError: (task, err) => {
      setResendTaskId(null);
      const reason = task?.error
        ? getReasonText(locale, "connector", task.error)
        : err
          ? getErrorDisplay(err, locale).description
          : getReasonText(locale, "connector", "unknown");
      setResendError(reason);
    },
  });

  if (detail.kind !== "onboarding" || !detail.accountStep) {
    return null;
  }

  const accountStep = detail.accountStep;
  const totalItems = detail.items.length;
  const approvedOrBeyondCount = detail.items.filter(
    (item) =>
      item.status === "approved" || item.status === "provisioned" || item.status === "failed",
  ).length;
  const grantedCount = detail.items.filter((item) => item.status === "provisioned").length;
  const failedGrantCount = detail.items.filter((item) => item.status === "failed").length;
  const allRejectedOrCancelled =
    totalItems > 0 &&
    detail.items.every((item) => item.status === "rejected" || item.status === "cancelled");
  const hasPartialTwoStepApproval = detail.items.some(
    (item) =>
      item.status === "pending" &&
      item.stepsTotal === 2 &&
      item.decisions.some((d) => d.decision === "approved"),
  );

  const approvalsStep: ProgressStep = {
    id: "approvals",
    label: t("onboarding.stepApprovals"),
    caption: allRejectedOrCancelled
      ? t("onboarding.stepNoAccountRejected")
      : hasPartialTwoStepApproval && approvedOrBeyondCount === 0
        ? t("onboarding.stepAwaitingStep2")
        : totalItems > 0
          ? t("onboarding.approvalsProgress", {
              approved: approvedOrBeyondCount,
              total: totalItems,
            })
          : undefined,
    state: allRejectedOrCancelled ? "error" : approvedOrBeyondCount > 0 ? "done" : "current",
  };

  const accountProgressStep: ProgressStep = {
    id: "account",
    label: t("onboarding.stepAccount"),
    caption:
      accountStep.status === "created"
        ? accountStep.createdAt
          ? `${t("onboarding.statusCreated")} · ${formatDateTime(accountStep.createdAt, locale)}`
          : t("onboarding.statusCreated")
        : accountStep.status === "creating"
          ? t("onboarding.statusCreating")
          : accountStep.status === "failed"
            ? t("onboarding.statusNotCreated")
            : allRejectedOrCancelled
              ? t("onboarding.stepNoAccountRejected")
              : t("onboarding.stepAwaitingFirstApproval"),
    state:
      accountStep.status === "created"
        ? "done"
        : accountStep.status === "creating"
          ? "current"
          : accountStep.status === "failed"
            ? "error"
            : "upcoming",
  };

  const emailProgressStep: ProgressStep = {
    id: "email",
    label: t("onboarding.stepEmail"),
    caption:
      accountStep.status === "created"
        ? t("onboarding.stepEmailSent")
        : t("onboarding.stepAfterAccount"),
    state: accountStep.status === "created" ? "done" : "upcoming",
  };

  const activeItemsTotal = detail.items.filter(
    (item) => item.status !== "rejected" && item.status !== "cancelled",
  ).length;

  const grantingProgressStep: ProgressStep = {
    id: "granting",
    label: t("onboarding.stepGranting"),
    caption:
      accountStep.status !== "created"
        ? t("onboarding.stepAfterAccount")
        : activeItemsTotal > 0
          ? t("onboarding.grantingProgress", {
              granted: grantedCount,
              total: activeItemsTotal,
            })
          : undefined,
    state:
      failedGrantCount > 0
        ? "error"
        : accountStep.status === "created" &&
            activeItemsTotal > 0 &&
            grantedCount >= activeItemsTotal
          ? "done"
          : accountStep.status === "created" && approvedOrBeyondCount > 0
            ? "current"
            : "upcoming",
  };

  return (
    <Panel>
      <PanelHeader title={t("onboarding.stepsTitle")} />
      <PanelBody pad>
        <div className="col gap-ui-12">
          <ProgressSteps
            ariaLabel={t("onboarding.stepsTitle")}
            steps={[approvalsStep, accountProgressStep, emailProgressStep, grantingProgressStep]}
          />
          {resendError ? (
            <span className="sm hint err-tx" role="alert">
              {resendError}
            </span>
          ) : null}
        </div>
      </PanelBody>
      {accountStep.status === "created" ? (
        <PanelFooter
          count={t("onboarding.stepEmailSent")}
          note={t("onboarding.stepEmailPasswordHint")}
          actions={
            isAdmin ? (
              resendPoll.isPolling ? (
                <StatusBadge label={t("common.sending")} tone="now" shape="progress" />
              ) : (
                <Button
                  variant="secondary"
                  size="sm"
                  busy={resendMutation.isPending}
                  busyLabel={t("common.sending")}
                  onClick={() => {
                    setResendError(null);
                    resendMutation.mutate(detail.beneficiary.id, {
                      onSuccess: (accepted) => {
                        setResendTaskId(accepted.taskId);
                      },
                      onError: (err) => {
                        setResendError(getErrorDisplay(err, locale).description);
                      },
                    });
                  }}
                >
                  {t("onboarding.sendEmailAgain")}
                </Button>
              )
            ) : undefined
          }
        />
      ) : null}
    </Panel>
  );
}
