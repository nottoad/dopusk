import type { ConnectorErrorReason } from "@dopusk/contract";
import { getReasonText } from "@dopusk/i18n/client";
import { useI18n } from "../../lib/i18n";
import type { JobPollFailureInfo } from "./useJobPoll";

export interface JobFailure {
  code: ConnectorErrorReason;
  waitedSeconds?: number;
}

export function toJobFailure(
  code: ConnectorErrorReason | undefined,
  info: JobPollFailureInfo | undefined,
): JobFailure {
  return {
    code: code ?? "unknown",
    ...(info?.notPickedUp ? { waitedSeconds: info.waitedSeconds } : {}),
  };
}

export function useJobFailureText(): (failure: JobFailure) => string {
  const { t, locale } = useI18n();
  return (failure) =>
    failure.waitedSeconds !== undefined
      ? t("systems.workerNotPicked", { seconds: failure.waitedSeconds })
      : getReasonText(locale, "connector", failure.code);
}
