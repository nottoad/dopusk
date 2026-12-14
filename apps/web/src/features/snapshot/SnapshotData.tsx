import type { ConnectorErrorReason } from "@dopusk/contract";
import { formatTime } from "@dopusk/i18n";
import { getReasonText } from "@dopusk/i18n/client";
import { Button, StatusBadge, Tag } from "@dopusk/ui";
import { useI18n } from "../../lib/i18n";
import { toIsoStringOrNull } from "../drift/driftHelpers";

const DEFAULT_SNAPSHOT_STALE_MS = 60 * 60 * 1000;

export interface SnapshotDataProps {
  snapshotAt: string | Date | null | undefined;
  snapshotMissing?: boolean;
  now?: Date;
  staleAfterMs?: number;
  isRefreshing?: boolean;
  errorCode?: ConnectorErrorReason | null;
  errorText?: string;
  onRefresh?: () => void;
  refreshAriaLabel?: string;
}

export function SnapshotData({
  snapshotAt: snapshotAtInput,
  snapshotMissing = false,
  now,
  staleAfterMs = DEFAULT_SNAPSHOT_STALE_MS,
  isRefreshing = false,
  errorCode = null,
  errorText,
  onRefresh,
  refreshAriaLabel,
}: SnapshotDataProps) {
  const { t, locale } = useI18n();

  const snapshotAt = toIsoStringOrNull(snapshotAtInput);
  const hasSnapshot = !snapshotMissing && typeof snapshotAt === "string" && snapshotAt.length > 0;
  const currentMs = (now ?? new Date()).getTime();
  const snapshotMs = hasSnapshot ? new Date(snapshotAt).getTime() : NaN;
  const isStale =
    hasSnapshot && Number.isFinite(snapshotMs) && currentMs - snapshotMs > staleAfterMs;

  const formattedTime = hasSnapshot ? formatTime(snapshotAt, locale) : "";

  const hasStatusOrError = Boolean((isRefreshing && !onRefresh) || errorText || errorCode);

  const primaryRow = (
    <div className="row gap-ui-8 items-center flex-wrap">
      {hasSnapshot ? (
        <span className={isStale ? "sm st warn whitespace-nowrap" : "sm mu whitespace-nowrap"}>
          {t("common.dataAsOf", { time: formattedTime })}
        </span>
      ) : (
        <span className="sm mu whitespace-nowrap">{t("common.noDataYet")}</span>
      )}

      {isStale ? <Tag tone="warn">{t("common.snapshotOlder")}</Tag> : null}

      {onRefresh ? (
        <Button
          variant="tertiary"
          size="sm"
          className="inline"
          aria-label={refreshAriaLabel}
          busy={isRefreshing}
          busyLabel={t("common.sending")}
          onClick={onRefresh}
        >
          {t("common.refresh")}
        </Button>
      ) : null}
    </div>
  );

  if (!hasStatusOrError) {
    return primaryRow;
  }

  return (
    <div className="col gap-ui-4 items-start">
      {primaryRow}
      <div className="row gap-ui-8 flex-wrap">
        {isRefreshing && !onRefresh ? (
          <StatusBadge label={t("common.sending")} tone="now" shape="progress" />
        ) : null}

        {errorText || errorCode ? (
          <span className="sm st err">
            {errorText ?? (errorCode ? getReasonText(locale, "connector", errorCode) : "")}
          </span>
        ) : null}
      </div>
    </div>
  );
}
