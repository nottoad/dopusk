import type { RequestDetail, RequestItemDetail } from "@dopusk/contract";
import { formatDateTime, formatUtcDate, type Locale } from "@dopusk/i18n";
import { getReasonText } from "@dopusk/i18n/client";
import type { StepState } from "@dopusk/ui";
import type { ReactNode } from "react";
import {
  formatApproverRole,
  formatAttemptsCount,
  formatEscalationReason,
  formatGrantOutcome,
  formatRequestEntityText,
  formatRequestParticipants,
  getApproversEscalation,
  getCancelReasonText,
  type TranslatorFn,
} from "./requestFormatters";

type StageState = "done" | "waiting" | "running" | "failed" | "closed" | "upcoming";

export interface StageRow {
  label: string;
  detail?: string;
  detailContent?: ReactNode;
  at?: string;
}

export interface ItemStage extends StageRow {
  id: "submitted" | "approval" | "awaiting_bundle" | "granting" | "active";
  state: StageState;
  steps?: StageRow[];
}

const miniState: Record<StageState, StepState> = {
  done: "done",
  waiting: "current",
  running: "current",
  failed: "error",
  closed: "upcoming",
  upcoming: "upcoming",
};

export function buildItemStages(
  item: RequestItemDetail,
  request: Pick<RequestDetail, "author" | "beneficiary" | "createdAt">,
  locale: Locale,
  t: TranslatorFn,
  accessLocation: "myAccess" | "person",
) {
  const { timeline } = item;
  const submitted = timeline.find((step) => step.stage === "submitted");
  const decisions = timeline.filter(
    (step) => step.stage === "approved" || step.stage === "rejected",
  );
  const awaiting = timeline.find((step) => step.stage === "awaiting_approval");
  const awaitingBundle = timeline.find((step) => step.stage === "awaiting_bundle");
  const newestFirst = [...timeline].reverse();
  const cancelled = newestFirst.find((step) => step.stage === "cancelled");
  const granting = newestFirst.find((step) => step.stage === "provisioning");
  const granted = newestFirst.find((step) => step.stage === "provisioned");
  const failed = newestFirst.find((step) => step.stage === "failed");
  const submissionAt = submitted?.at ?? request.createdAt;
  const submitter = submitted?.actor ?? request.author;
  const system = item.entitlement.system.name;
  const isLevelChange = item.kind === "level";
  const term = isLevelChange
    ? ""
    : item.requestedUntil
      ? t("requests.activeUntil", { date: formatUtcDate(item.requestedUntil, locale) })
      : t("common.noExpiry");
  const lastDecision = decisions.at(-1);
  const stepsTotal = awaiting?.stepsTotal ?? item.stepsTotal;
  const approvalStep =
    awaiting?.step ?? item.currentStep ?? Math.min(stepsTotal, decisions.length + 1);
  const waitingSince = lastDecision?.at ?? submissionAt;
  const approvers = awaiting?.approvers ?? item.currentApprovers;
  const waitingEscalation = getApproversEscalation(approvers);
  const waitingFor = approvers?.noApprover
    ? t("requests.nowNoApprover")
    : t(
        !approvers
          ? "status.pending"
          : approvers.kind === "owners"
            ? waitingEscalation === "no_other_owner"
              ? "requests.waitingForSystemOwners"
              : "requests.waitingForOwners"
            : approvers.kind === "owners_or_admins"
              ? "requests.waitingForOwnersOrAdmins"
              : "requests.waitingForAdmins",
      );
  const waitingPeople = approvers?.people ?? [];
  const waitingDetail = formatRequestEntityText(
    [waitingFor, ...waitingPeople.flatMap((person, index) => [index === 0 ? " · " : ", ", person])],
    "",
  );
  const escalationRow = (reason: "no_other_owner"): StageRow => ({
    label: t("requests.stageEscalated"),
    detail: formatEscalationReason(reason, t),
  });
  const decisionRows = decisions.map((step) => {
    const detail = formatRequestEntityText([
      step.actor,
      step.role ? formatApproverRole(step.role, t) : "",
      item.status === "pending" || decisions.length > 1
        ? t(step.stage === "approved" ? "requests.activityApproved" : "requests.activityRejected")
        : "",
      step.comment ? t("requests.quotedComment", { comment: step.comment }) : "",
    ]);
    return {
      label: t("requests.stageStep", { step: step.step }),
      detail: detail.text,
      detailContent: detail.content,
      at: step.at,
      escalation: step.escalation,
    };
  });
  const decisionStepRows: StageRow[] = decisionRows.flatMap(({ escalation, ...row }) =>
    escalation ? [row, escalationRow(escalation)] : [row],
  );
  const lastDecisionRow = decisionRows.at(-1);
  const cancelReason = getCancelReasonText(cancelled?.reason ?? item.cancelReason, locale);
  const cancelDetail = [
    cancelReason,
    cancelled?.comment && t("requests.quotedComment", { comment: cancelled.comment }),
  ]
    .filter(Boolean)
    .join(" · ");
  const failureReason = getReasonText(locale, "connector", failed?.reason ?? "unknown");
  const stamp = (at?: string) => (at ? formatDateTime(at, locale, { style: "shortMonth" }) : "");
  const summarize = (...parts: string[]) => parts.filter(Boolean).join(" · ");

  const approval: ItemStage = {
    id: "approval",
    label: t("requests.activityApproved"),
    state: "done",
    detail: decisionRows.length === 1 ? lastDecisionRow?.detail : undefined,
    detailContent: decisionRows.length === 1 ? lastDecisionRow?.detailContent : undefined,
    at: decisionRows.length === 1 ? lastDecisionRow?.at : undefined,
    steps:
      decisionRows.length > 1
        ? decisionStepRows
        : lastDecisionRow?.escalation
          ? [escalationRow(lastDecisionRow.escalation)]
          : undefined,
  };
  const grant: ItemStage = {
    id: "granting",
    label: t(isLevelChange ? "requests.levelApplying" : "requests.stepGranting"),
    state: "upcoming",
    detail: system,
  };
  const active: ItemStage = {
    id: "active",
    label: t("requests.stepActive"),
    state: "upcoming",
    detail: term,
  };

  let summary: string;
  switch (item.status) {
    case "pending":
      if (awaitingBundle) {
        summary = summarize(t("requests.stageAwaitingBundle"), stamp(lastDecision?.at), term);
        break;
      }
      approval.label = t("requests.stepApproval");
      approval.state = "waiting";
      approval.detail = t("requests.nowStepOf", { step: approvalStep, total: stepsTotal });
      approval.detailContent = undefined;
      approval.at = undefined;
      approval.steps = [
        ...decisionStepRows,
        {
          label: t("requests.stageStep", { step: approvalStep }),
          detail: waitingDetail.text,
          detailContent: waitingDetail.content,
          at: waitingSince,
        },
        ...(waitingEscalation ? [escalationRow(waitingEscalation)] : []),
      ];
      summary = summarize(
        approval.detail,
        waitingFor,
        waitingEscalation ? t("requests.summaryEscalated") : "",
        stamp(waitingSince),
        term,
      );
      break;
    case "rejected":
      approval.label = t("requests.stepRejected");
      approval.state = "failed";
      summary = summarize(
        approval.label,
        lastDecision?.actor.fullName ?? "",
        stamp(lastDecision?.at),
      );
      break;
    case "cancelled":
      approval.label = t("requests.stepCancelled");
      approval.state = "closed";
      approval.detail = cancelDetail;
      approval.detailContent = undefined;
      approval.at = cancelled?.at;
      approval.steps = decisionStepRows;
      summary = summarize(approval.label, cancelReason, stamp(cancelled?.at));
      break;
    case "approved": {
      const retryAttempt =
        granting?.attempts && granting.attempts > 0
          ? t("requests.grantAttempt", { count: granting.attempts })
          : "";
      const retryReason = granting?.reason
        ? getReasonText(locale, "connector", granting.reason)
        : "";
      grant.state = "running";
      grant.detail = summarize(system, retryAttempt, retryReason);
      grant.at = granting?.at;
      summary = summarize(
        isLevelChange ? grant.label : t("requests.summaryGranting", { system }),
        retryAttempt,
        retryReason,
        stamp(grant.at),
        term,
      );
      break;
    }
    case "failed": {
      const failedAttempts =
        failed?.attempts && failed.attempts > 0
          ? formatAttemptsCount(failed.attempts, locale, t)
          : "";
      grant.label = t(isLevelChange ? "requests.levelFailed" : "requests.stepFailed");
      grant.state = "failed";
      grant.detail = summarize(failureReason, system, failedAttempts);
      grant.at = failed?.at;
      summary = summarize(
        isLevelChange ? grant.label : t("requests.notGrantedReason", { reason: failureReason }),
        isLevelChange ? failureReason : "",
        system,
        failedAttempts,
        stamp(grant.at),
      );
      break;
    }
    case "provisioned":
      grant.label = t(isLevelChange ? "requests.levelApplied" : "requests.activityGranted");
      grant.state = "done";
      grant.detail = summarize(
        system,
        granted?.outcome ? formatGrantOutcome(granted.outcome, t) : "",
      );
      grant.at = granted?.at;
      active.state = "done";
      summary = summarize(
        grant.label,
        stamp(grant.at),
        term,
        t(accessLocation === "myAccess" ? "requests.inMyAccess" : "requests.inPerson"),
      );
      break;
  }

  if (granting?.at && grant.state !== "running") {
    const grantingAttempts =
      item.status === "provisioned" && granting.attempts && granting.attempts > 1
        ? formatAttemptsCount(granting.attempts, locale, t)
        : undefined;
    grant.steps = [
      {
        label: t(isLevelChange ? "requests.levelApplying" : "requests.activityGranting"),
        ...(grantingAttempts ? { detail: grantingAttempts } : {}),
        at: granting.at,
      },
    ];
  }

  const submissionDetail = formatRequestParticipants(submitter, request.beneficiary);
  const stages: ItemStage[] = [
    {
      id: "submitted",
      label: t("requests.stepSent"),
      state: "done",
      detail: submissionDetail.text,
      detailContent: submissionDetail.content,
      at: submissionAt,
    },
    approval,
  ];
  if (item.status === "pending" && awaitingBundle) {
    stages.push({
      id: "awaiting_bundle",
      label: t("requests.stageAwaitingBundle"),
      state: "waiting",
      at: lastDecision?.at,
    });
  }
  if (item.status !== "cancelled" && item.status !== "rejected") {
    stages.push(grant, active);
  }
  return {
    stages,
    miniStates: [
      miniState.done,
      item.status === "pending" && awaitingBundle ? miniState.waiting : miniState[approval.state],
      miniState[grant.state],
      miniState[active.state],
    ],
    stageNumber: stages.filter((stage) => stage.state !== "upcoming").length,
    summary,
  };
}
