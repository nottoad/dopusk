import { formatDateTime, type Locale } from "@dopusk/i18n";
import { CheckIcon, XIcon } from "@dopusk/ui";
import type { ReactNode } from "react";
import { useI18n } from "../../lib/i18n";
import type { ItemStage } from "./itemStages";

function StageTime({ at, locale }: { at?: string; locale: Locale }) {
  return at ? (
    <time className="request-stage-time sm mu mono" dateTime={at}>
      {formatDateTime(at, locale, { style: "shortMonth" })}
    </time>
  ) : null;
}

export function ItemStageTimeline({
  id,
  stages,
  accessLink,
  failureAction,
  rejectedAction,
}: {
  id: string;
  stages: ItemStage[];
  accessLink: ReactNode;
  failureAction: ReactNode;
  rejectedAction: ReactNode;
}) {
  const { t, locale } = useI18n();
  return (
    <ol id={id} className="request-stages" aria-label={t("requests.timelineAria")}>
      {stages.map((stage) => {
        const action =
          stage.id === "active" && stage.state === "done"
            ? accessLink
            : stage.state === "failed"
              ? stage.id === "granting"
                ? failureAction
                : rejectedAction
              : null;
        return (
          <li
            key={stage.id}
            className="request-stage"
            data-state={stage.state}
            aria-current={
              stage.state === "waiting" || stage.state === "running" ? "step" : undefined
            }
          >
            <div className="request-stage-row">
              <span className="request-stage-node" aria-hidden="true">
                {stage.state === "done" ? <CheckIcon size={12} /> : null}
                {stage.state === "failed" ? <XIcon size={12} /> : null}
              </span>
              <span className="request-stage-label">{stage.label}</span>
              {stage.detail ? (
                <span className="request-stage-detail">{stage.detailContent ?? stage.detail}</span>
              ) : null}
              <StageTime at={stage.at} locale={locale} />
            </div>
            {stage.steps?.length ? (
              <ul className="request-stage-steps">
                {stage.steps.map((step, index) => (
                  <li key={`${step.label}-${index}`} className="request-stage-row">
                    <span className="request-stage-dot" aria-hidden="true" />
                    <span className="mu">{step.label}</span>
                    {step.detail ? (
                      <span className="request-stage-detail">
                        {step.detailContent ?? step.detail}
                      </span>
                    ) : null}
                    <StageTime at={step.at} locale={locale} />
                  </li>
                ))}
              </ul>
            ) : null}
            {action ? (
              <div className="request-stage-row">
                <div className="request-stage-action">{action}</div>
              </div>
            ) : null}
          </li>
        );
      })}
    </ol>
  );
}
