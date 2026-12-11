import type { ReconcileMode, RequestDetail } from "@dopusk/contract";
import { formatDateTime, selectPlural } from "@dopusk/i18n";
import {
  Button,
  EmptyState,
  Panel,
  PanelBody,
  PanelHeader,
  StatusBadge,
  type SummaryProps,
  type SummarySegment,
} from "@dopusk/ui";
import { useI18n } from "../../lib/i18n";
import { OffboardingStepsPanel, summarizeOffboarding } from "../offboarding";
import type { TranslatorFn } from "./requestFormatters";

export function getOffboardingPageSummary(
  detail: RequestDetail,
  isAdmin: boolean,
  summaryLabel: string,
  t: TranslatorFn,
): SummaryProps {
  if (!isAdmin || !detail.offboarding) {
    return { state: "unavailable", label: summaryLabel };
  }
  const summary = summarizeOffboarding({ ...detail.offboarding, status: detail.status });
  if (summary.totalSteps === 0) {
    return { state: "unavailable", label: summaryLabel };
  }

  const candidates: SummarySegment[] = [
    { tone: "ink", value: summary.doneSteps, label: t("offboarding.summarySegDone") },
    { tone: "now-o", value: summary.inProgressCount, label: t("requests.summarySegPending") },
    { tone: "err", value: summary.failedCount, label: t("offboarding.summarySegFailed") },
    { tone: "neutral", value: summary.unknownCount, label: t("offboarding.summarySegUnknown") },
  ];
  const segments = candidates.filter((seg) => seg.value > 0);

  return {
    state: "ready",
    label: summaryLabel,
    figure: summary.doneSteps,
    unit: t("offboarding.summaryStepsUnit", { total: summary.totalSteps }),
    tone:
      summary.failedCount > 0 || detail.status === "failed"
        ? "err"
        : summary.isInProgress
          ? "now"
          : "default",
    segments,
  };
}

export function OffboardingNowContent({
  detail,
  isAdmin,
  retryBusy,
  retryWaiting,
  retryError,
  onRetry,
}: {
  detail: RequestDetail;
  isAdmin: boolean;
  retryBusy: boolean;
  retryWaiting: boolean;
  retryError?: string;
  onRetry: () => void;
}) {
  const { t, locale } = useI18n();

  if (!isAdmin) {
    if (detail.status === "failed") {
      return (
        <div className="li justify-between flex-wrap">
          <div className="col w-full sm:w-auto sm:flex-1 min-w-0 gap-ui-4">
            <div className="row gap-ui-8 flex-wrap">
              <StatusBadge label={t("offboarding.status.failed")} tone="err" shape="cross" />
              <span className="b">{t("offboarding.request.actionNeeded")}</span>
            </div>
            <span className="sm mu">{t("offboarding.request.needsAdminAction")}</span>
          </div>
        </div>
      );
    }
    if (detail.status === "in_progress" || detail.status === "pending") {
      return (
        <div className="li justify-between flex-wrap">
          <div className="col w-full sm:w-auto sm:flex-1 min-w-0 gap-ui-4">
            <div className="row gap-ui-8 flex-wrap">
              <StatusBadge label={t("offboarding.status.inProgress")} tone="now" shape="progress" />
              <span className="b">{t("offboarding.now.inProgressTitle")}</span>
            </div>
          </div>
        </div>
      );
    }
    return (
      <div className="li justify-between flex-wrap">
        <div className="col w-full sm:w-auto sm:flex-1 min-w-0 gap-ui-4">
          <div className="row gap-ui-8 flex-wrap">
            <StatusBadge label={t("offboarding.status.completed")} tone="default" shape="check" />
            <span className="b">{t("offboarding.request.allRemoved")}</span>
          </div>
          {detail.closedAt ? (
            <span className="sm mu mono">{formatDateTime(detail.closedAt, locale)}</span>
          ) : null}
        </div>
      </div>
    );
  }

  if (!detail.offboarding) {
    if (detail.status === "failed") {
      return (
        <div className="li justify-between flex-wrap">
          <div className="col w-full sm:w-auto sm:flex-1 min-w-0 gap-ui-4">
            <div className="row gap-ui-8 flex-wrap">
              <StatusBadge label={t("offboarding.step.failed")} tone="err" shape="cross" />
              <span className="b">{t("offboarding.request.actionNeeded")}</span>
            </div>
            <span className="sm mu">{t("offboarding.request.noStepHistory")}</span>
          </div>
        </div>
      );
    }
    if (detail.status === "in_progress" || detail.status === "pending") {
      return (
        <div className="li justify-between flex-wrap">
          <div className="col w-full sm:w-auto sm:flex-1 min-w-0 gap-ui-4">
            <div className="row gap-ui-8 flex-wrap">
              <StatusBadge label={t("offboarding.status.inProgress")} tone="now" shape="progress" />
              <span className="b">{t("offboarding.now.inProgressTitle")}</span>
            </div>
          </div>
        </div>
      );
    }
    return (
      <div className="li justify-between flex-wrap">
        <div className="col w-full sm:w-auto sm:flex-1 min-w-0 gap-ui-4">
          <div className="row gap-ui-8 flex-wrap">
            <StatusBadge label={t("offboarding.status.completed")} tone="default" shape="check" />
            <span className="b">
              {detail.closedAt
                ? t("offboarding.now.completedTitle", {
                    date: formatDateTime(detail.closedAt, locale),
                  })
                : t("offboarding.now.completedTitleNoDate")}
            </span>
          </div>
          <span className="sm mu">{t("offboarding.request.noStepHistory")}</span>
        </div>
      </div>
    );
  }

  const offboarding = detail.offboarding;
  const summary = summarizeOffboarding({ ...offboarding, status: detail.status });

  if (summary.failedCount > 0 || detail.status === "failed") {
    const headline =
      summary.doneSteps > 0
        ? t("offboarding.request.partlyCompleteActionNeeded")
        : t("offboarding.request.actionNeeded");
    const remainingText =
      summary.remainingCount > 0
        ? selectPlural(summary.remainingCount, locale, {
            one: t("offboarding.request.remainingActionOne", { count: summary.remainingCount }),
            few: t("offboarding.request.remainingActionFew", { count: summary.remainingCount }),
            other: t("offboarding.request.remainingActionOther", { count: summary.remainingCount }),
          })
        : undefined;
    const bodyText = [
      remainingText,
      summary.isInProgress ? t("offboarding.now.inProgressBody") : t("offboarding.now.failedBody"),
    ]
      .filter(Boolean)
      .join(" · ");
    const retryButtonLabel =
      summary.failedCount <= 1
        ? t("common.retry")
        : t("offboarding.action.retryFailedCount", { count: summary.failedCount });

    return (
      <div className="li justify-between flex-wrap">
        <div className="col w-full sm:w-auto sm:flex-1 min-w-0 gap-ui-4">
          <div className="row gap-ui-8 flex-wrap">
            <StatusBadge label={t("offboarding.step.failed")} tone="err" shape="cross" />
            <span className="b">{headline}</span>
          </div>
          {bodyText ? <span className="sm mu">{bodyText}</span> : null}
          {retryError ? (
            <span className="hint err-tx" role="alert">
              {retryError}
            </span>
          ) : null}
        </div>
        {retryWaiting ? (
          <StatusBadge label={t("offboarding.status.inProgress")} tone="now" shape="progress" />
        ) : offboarding.canRetry ? (
          <Button
            variant="primary"
            size="sm"
            busy={retryBusy}
            busyLabel={t("common.sending")}
            onClick={onRetry}
          >
            {retryButtonLabel}
          </Button>
        ) : null}
      </div>
    );
  }

  if (summary.isInProgress || retryWaiting) {
    return (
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
  }

  if (summary.unknownCount > 0) {
    return (
      <div className="li justify-between flex-wrap">
        <div className="col w-full sm:w-auto sm:flex-1 min-w-0 gap-ui-4">
          <div className="row gap-ui-8 flex-wrap">
            <StatusBadge label={t("offboarding.status.completed")} tone="default" shape="check" />
            <span className="b">
              {detail.closedAt
                ? t("offboarding.now.completedTitle", {
                    date: formatDateTime(detail.closedAt, locale),
                  })
                : t("offboarding.now.completedTitleNoDate")}
            </span>
          </div>
          <span className="sm mu">
            {t("offboarding.request.unknownHistorySummary", { count: summary.unknownCount })}
          </span>
        </div>
      </div>
    );
  }

  const completedSubtitle = [
    detail.closedAt ? formatDateTime(detail.closedAt, locale) : "",
    t("offboarding.now.completedBody"),
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <div className="li justify-between flex-wrap">
      <div className="col w-full sm:w-auto sm:flex-1 min-w-0 gap-ui-4">
        <div className="row gap-ui-8 flex-wrap">
          <StatusBadge label={t("offboarding.status.completed")} tone="default" shape="check" />
          <span className="b">{t("offboarding.request.allRemoved")}</span>
        </div>
        <span className="sm mu">{completedSubtitle}</span>
      </div>
    </div>
  );
}

export function OffboardingRequestSteps({
  detail,
  isAdmin,
  retryBusy,
  retryWaiting,
  onRetry,
  systemCeilings,
}: {
  detail: RequestDetail;
  isAdmin: boolean;
  retryBusy: boolean;
  retryWaiting: boolean;
  onRetry: () => void;
  systemCeilings?: ReadonlyMap<string, ReconcileMode>;
}) {
  const { t } = useI18n();

  if (!isAdmin) {
    return null;
  }

  if (!detail.offboarding) {
    return (
      <Panel>
        <PanelHeader title={t("offboarding.stepsTitle")} />
        <PanelBody>
          <EmptyState
            variant="inline"
            title={t("offboarding.request.noStepHistoryTitle")}
            description={t("offboarding.request.noStepHistory")}
          />
        </PanelBody>
      </Panel>
    );
  }

  const summary = summarizeOffboarding({ ...detail.offboarding, status: detail.status });

  return (
    <OffboardingStepsPanel
      accounts={detail.offboarding.accounts}
      grants={detail.offboarding.grants}
      isInProgress={summary.isInProgress || retryWaiting}
      isAdmin={isAdmin}
      canRetry={detail.offboarding.canRetry && !retryWaiting}
      retryBusy={retryBusy}
      onRetry={onRetry}
      systemCeilings={systemCeilings}
    />
  );
}
