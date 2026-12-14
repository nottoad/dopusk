import type { ConnectorErrorReason, OutboxStatus } from "@dopusk/contract";
import { formatTime } from "@dopusk/i18n";
import { getReasonText } from "@dopusk/i18n/client";
import { Button, StatusBadge } from "@dopusk/ui";
import { useI18n } from "../../lib/i18n";

export interface JobStatusProps {
  status: OutboxStatus | null | undefined;
  finishedAt?: string;
  errorCode?: ConnectorErrorReason | null;
  onRetry?: () => void;
  retrying?: boolean;
}

export function JobStatus({
  status,
  finishedAt,
  errorCode,
  onRetry,
  retrying = false,
}: JobStatusProps) {
  const { t, locale } = useI18n();

  if (!status) {
    return null;
  }

  if (status === "queued") {
    return <StatusBadge label={t("status.granting")} tone="now" shape="progress" />;
  }

  if (status === "done") {
    return (
      <div className="row gap-ui-8 flex-wrap">
        <StatusBadge label={t("status.granted")} tone="default" shape="check" />
        {finishedAt ? <span className="sm mu mono">{formatTime(finishedAt, locale)}</span> : null}
      </div>
    );
  }

  return (
    <div className="row gap-ui-8 flex-wrap">
      <StatusBadge label={t("status.notGranted")} tone="err" shape="cross" />
      <span className="sm mu">{getReasonText(locale, "connector", errorCode ?? "unknown")}</span>
      {onRetry ? (
        <Button
          variant="secondary"
          size="sm"
          busy={retrying}
          busyLabel={t("common.sending")}
          onClick={onRetry}
        >
          {t("common.retry")}
        </Button>
      ) : null}
    </div>
  );
}
