import { type SystemLastCheck, systemLastCheckSchema, type TaskResponse } from "@dopusk/contract";
import { formatTime } from "@dopusk/i18n";
import { getReasonText } from "@dopusk/i18n/client";
import { StatusBadge } from "@dopusk/ui";
import { useI18n } from "../../lib/i18n";
import { type JobFailure, toJobFailure, useJobFailureText } from "../tasks/jobFailure";
import type { JobPollFailureInfo } from "../tasks/useJobPoll";

export type ConnectionCheckOutcome =
  | { kind: "result"; result: SystemLastCheck }
  | { kind: "failed"; failure: JobFailure }
  | { kind: "invalid" };

export function readConnectionCheckResult(result: TaskResponse["result"]): ConnectionCheckOutcome {
  // Eden decodes ISO datetimes in the task response.
  const checkedAt = result?.checkedAt;
  const payload =
    checkedAt instanceof Date && Number.isFinite(checkedAt.getTime())
      ? { ...result, checkedAt: checkedAt.toISOString() }
      : result;
  const parsed = systemLastCheckSchema.safeParse(payload);
  return parsed.success ? { kind: "result", result: parsed.data } : { kind: "invalid" };
}

export function connectionCheckPollFailure(
  task: TaskResponse | undefined,
  info: JobPollFailureInfo | undefined,
): ConnectionCheckOutcome {
  if (task?.status === "failed" && task.error === undefined) {
    return { kind: "invalid" };
  }
  return { kind: "failed", failure: toJobFailure(task?.error, info) };
}

export function ConnectionCheckStatus({
  lastCheck,
  outcome,
}: {
  lastCheck?: SystemLastCheck;
  outcome?: ConnectionCheckOutcome;
}) {
  const { t, locale } = useI18n();
  const failureText = useJobFailureText();
  const check = outcome?.kind === "result" ? outcome.result : outcome ? undefined : lastCheck;
  const ok = outcome?.kind === "failed" || outcome?.kind === "invalid" ? false : check?.ok;
  const label = t(
    ok === undefined ? "systems.notChecked" : ok ? "systems.connected" : "systems.notConnected",
  );

  let summary: string | undefined;
  if (outcome?.kind === "invalid") {
    summary = t("reason.check.invalidResult");
  } else if (outcome?.kind === "failed") {
    summary = failureText(outcome.failure);
  } else if (check) {
    summary = check.ok
      ? formatTime(check.checkedAt, locale)
      : getReasonText(locale, "connector", check.error.code);
  }

  const permissions =
    check?.ok === false && check.missingPermissions.length > 0
      ? t("reason.check.missingPermissions", {
          details: check.missingPermissions
            .map((code) => getReasonText(locale, "checkPermission", code))
            .join(", "),
        })
      : undefined;
  const warnings = (check?.warnings ?? []).map((code) => ({
    code,
    text: getReasonText(locale, "checkWarning", code),
  }));

  return (
    <div className="col gap-1 max-w-52">
      <div className="row flex-wrap gap-2">
        <StatusBadge
          label={label}
          reason={ok ? undefined : summary}
          tone={ok === undefined ? "muted" : ok ? "default" : "err"}
          shape={ok === undefined ? "circle" : ok ? "check" : "cross"}
        />
        {ok && summary ? <span className="sm mu mono">{summary}</span> : null}
      </div>
      {permissions ? <span className="sm mu">{permissions}</span> : null}
      {warnings.length > 0 ? (
        // One line per warning: the grid keeps them from widening the column's minimum.
        <div className="cell-cut gap-1">
          {warnings.map(({ code, text }) => (
            <span key={code} className="sm mu cut" title={text}>
              {text}
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}
