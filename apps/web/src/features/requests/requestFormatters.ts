import type {
  CancelReason,
  ConnectorErrorReason,
  CurrentApprovers,
  PersonSummary,
  RequestDetail,
  RequestItemDetail,
  RequestKind,
  RequestStatus,
  TimelineStep,
} from "@dopusk/contract";
import {
  formatDateTime,
  formatUnitDays,
  formatUtcDate,
  type Locale,
  selectPlural,
  type TranslationKey,
  type TranslationParams,
} from "@dopusk/i18n";
import { getReasonText } from "@dopusk/i18n/client";
import type { ActivityLogEntry, AvatarKind, StatusShape, StatusTone } from "@dopusk/ui";
import { useQuery } from "@tanstack/react-query";
import { createElement, Fragment } from "react";
import { meQueryOptions, useEffectiveSettings } from "../../services";
import { PersonLink, ResourceLink } from "../links";
import { accessLevelLabel } from "../request-form/accessLevel";

export type TranslatorFn = (key: TranslationKey, params?: TranslationParams) => string;

export function formatRequestItemLevel(
  item: Pick<RequestItemDetail, "kind" | "level" | "currentLevel">,
  t: TranslatorFn,
): string | undefined {
  if (item.level === undefined) return undefined;
  const level = accessLevelLabel(item.level, t);
  if (item.kind === "level" && item.currentLevel !== undefined) {
    return t("requests.levelChangeValue", {
      previous: accessLevelLabel(item.currentLevel, t),
      level,
    });
  }
  return t("common.accessLevelValue", { level });
}

export function formatRequestNumber(id: number): string {
  return String(id).padStart(4, "0");
}

export function formatRequestNumberPrefix(locale: Locale): string {
  return locale === "ru" ? "№\u00a0" : "#";
}

export function getAvatarKind(person: PersonSummary): AvatarKind {
  if (person.kind === "service") return "service";
  if (person.kind === "guest") return "external";
  return "person";
}

export function getRequestTypeLabel(
  kind: RequestKind,
  hasExtensions: boolean,
  t: TranslatorFn,
): string {
  if (kind === "onboarding") return t("requests.typeOnboarding");
  if (kind === "offboarding") return t("requests.typeOffboarding");
  if (hasExtensions) return t("requests.typeExtension");
  return t("requests.typeAccess");
}

export function getRequestStatusBadgeProps(
  status: RequestStatus,
  t: TranslatorFn,
): { label: string; tone: StatusTone; shape: StatusShape } {
  switch (status) {
    case "pending":
      return { label: t("status.pending"), tone: "default", shape: "clock" };
    case "in_progress":
      return { label: t("requests.statusInProgress"), tone: "now", shape: "progress" };
    case "completed":
      return { label: t("requests.statusCompleted"), tone: "default", shape: "check" };
    case "rejected":
      return { label: t("requests.statusRejected"), tone: "err", shape: "cross" };
    case "cancelled":
      return { label: t("requests.statusCancelled"), tone: "muted", shape: "cross" };
    case "failed":
      return { label: t("requests.statusFailed"), tone: "err", shape: "cross" };
  }
}

export function getItemStatusBadgeProps(
  item: RequestItemDetail,
  t: TranslatorFn,
): { label: string; tone: StatusTone; shape: StatusShape } {
  const isLevelChange = item.kind === "level";
  switch (item.status) {
    case "pending":
      if (item.canDecide) {
        return { label: t("status.awaitsYourDecision"), tone: "now", shape: "clock" };
      }
      if (item.timeline.some((step) => step.stage === "awaiting_bundle")) {
        return { label: t("requests.summaryAwaitingBundle"), tone: "default", shape: "clock" };
      }
      return { label: t("status.pending"), tone: "default", shape: "clock" };
    case "approved":
      return {
        label: t(isLevelChange ? "requests.levelApplying" : "status.granting"),
        tone: "now",
        shape: "progress",
      };
    case "provisioned":
      return {
        label: t(isLevelChange ? "requests.levelApplied" : "status.granted"),
        tone: "default",
        shape: "check",
      };
    case "rejected":
      return { label: t("status.rejected"), tone: "err", shape: "cross" };
    case "cancelled":
      return { label: t("status.cancelled"), tone: "muted", shape: "circle" };
    case "failed":
      return {
        label: t(isLevelChange ? "requests.levelFailed" : "status.notGranted"),
        tone: "err",
        shape: "cross",
      };
  }
}

export function getCancelReasonText(reason: CancelReason | undefined, locale: Locale): string {
  const code = reason ?? "author_cancelled";
  return getReasonText(
    locale,
    "cancel",
    code,
    code === "auto_cancel_timeout" ? { days: formatUnitDays(14, locale) } : undefined,
  );
}

export function getFailedReasonFromItem(item: RequestItemDetail): ConnectorErrorReason {
  for (let i = item.timeline.length - 1; i >= 0; i -= 1) {
    const step = item.timeline[i];
    if (step?.stage === "failed") {
      return step.reason;
    }
  }
  return "unknown";
}

export function getConnectorReasonDetail(
  reason: ConnectorErrorReason,
  locale: Locale,
  isAdmin: boolean,
): { short: string; action?: string } {
  const short = getReasonText(locale, "connector", reason);
  if (!isAdmin || reason === "protected_account") {
    return { short };
  }
  const actionKey = `reason.connector.${reason}.action` as TranslationKey;
  const action = getReasonText(locale, "connector", `${reason}.action` as ConnectorErrorReason);
  return {
    short,
    action: action !== actionKey ? action : undefined,
  };
}

export type ApproverRole = NonNullable<
  Extract<TimelineStep, { stage: "approved" | "rejected" }>["role"]
>;
export type ProvisionOutcome = NonNullable<
  Extract<TimelineStep, { stage: "provisioned" }>["outcome"]
>;

export function formatApproverRole(role: ApproverRole, t: TranslatorFn): string {
  switch (role) {
    case "owner":
      return t("requests.approverRole.owner");
    case "systemOwner":
      return t("requests.approverRole.systemOwner");
    case "admin":
      return t("requests.approverRole.admin");
  }
}

export function formatGrantOutcome(outcome: ProvisionOutcome, t: TranslatorFn): string {
  return outcome === "already"
    ? t("requests.grantOutcome.already")
    : t("requests.grantOutcome.changed");
}

export function formatAttemptsCount(count: number, locale: Locale, t: TranslatorFn): string {
  const key = selectPlural(count, locale, {
    one: "requests.attemptsCountOne",
    few: "requests.attemptsCountFew",
    other: "requests.attemptsCountOther",
  }) as TranslationKey;
  return t(key, { count });
}

export function getApproversEscalation(
  approvers?: CurrentApprovers,
): CurrentApprovers["escalation"] {
  return approvers?.escalation ?? approvers?.escalationReason;
}

export function formatEscalationReason(
  reason: NonNullable<CurrentApprovers["escalation"]>,
  t: TranslatorFn,
): string {
  switch (reason) {
    case "no_other_owner":
      return t("reason.approval.no_other_owner");
  }
}

export function formatCurrentApprovers(item: RequestItemDetail, t: TranslatorFn): string {
  const approvers = item.currentApprovers;
  if (!approvers) return t("requests.nowDecideAdmins");
  if (approvers.noApprover) return t("requests.nowNoApprover");
  if (approvers.kind === "admins") return t("requests.nowDecideAdmins");
  const names = (approvers.people ?? []).map((p) => p.fullName).filter(Boolean);
  if (names.length === 0) return t("requests.nowDecideAdmins");
  if (approvers.kind === "owners_or_admins") {
    return t("requests.nowDecideOwnersOrAdmins", { owners: names.join(", ") });
  }
  return t("requests.nowDecideOwners", { owners: names.join(", ") });
}

export function formatItemsCountLabel(count: number, locale: Locale, t: TranslatorFn): string {
  const key = selectPlural(count, locale, {
    one: "requests.itemCountOne",
    few: "requests.itemCountFew",
    other: "requests.itemCountOther",
  }) as TranslationKey;
  return t(key, { count });
}

export function formatRequestDetailTitle(
  detail: RequestDetail,
  locale: Locale,
  t: TranslatorFn,
): string {
  if (detail.kind === "onboarding") {
    return t("requests.detailTitleOnboarding", { person: detail.beneficiary.fullName });
  }
  if (detail.kind === "offboarding") {
    return t("requests.detailTitleOffboarding", { person: detail.beneficiary.fullName });
  }
  const count = detail.items.length;
  const key = selectPlural(count, locale, {
    one: "requests.detailTitleAccessOne",
    few: "requests.detailTitleAccessFew",
    other: "requests.detailTitleAccessOther",
  }) as TranslationKey;
  return t(key, { count });
}

export function formatAllGrantedLabel(count: number, locale: Locale, t: TranslatorFn): string {
  const key = selectPlural(count, locale, {
    one: "requests.nowAllGrantedOne",
    few: "requests.nowAllGrantedFew",
    other: "requests.nowAllGrantedOther",
  }) as TranslationKey;
  return t(key, { count });
}

export function formatSummaryRequestsUnit(count: number, locale: Locale, t: TranslatorFn): string {
  const key = selectPlural(count, locale, {
    one: "requests.summaryRequestsOne",
    few: "requests.summaryRequestsFew",
    other: "requests.summaryRequestsOther",
  }) as TranslationKey;
  return t(key);
}

export function formatSummaryGrantedUnit(
  grantedCount: number,
  total: number,
  locale: Locale,
  t: TranslatorFn,
): string {
  const key = selectPlural(grantedCount, locale, {
    one: "requests.summaryGrantedUnitOne",
    few: "requests.summaryGrantedUnitFew",
    other: "requests.summaryGrantedUnitOther",
  }) as TranslationKey;
  return t(key, { total });
}

export function formatActivityShowMoreLabel(
  count: number,
  locale: Locale,
  t: TranslatorFn,
): string {
  const key = selectPlural(count, locale, {
    one: "requests.activityShowMoreOne",
    few: "requests.activityShowMoreFew",
    other: "requests.activityShowMoreOther",
  }) as TranslationKey;
  return t(key, { count });
}

type RequestEntityTextPart =
  | string
  | PersonSummary
  | Pick<RequestItemDetail["entitlement"], "id" | "name">;

function RequestEntityText({
  parts,
  separator,
}: {
  parts: readonly RequestEntityTextPart[];
  separator: string;
}) {
  const me = useQuery(meQueryOptions()).data;
  const settings = useEffectiveSettings().data;
  const viewer = { me, settings };
  const content = parts.flatMap((part, index) => {
    const node =
      typeof part === "string"
        ? part
        : "fullName" in part
          ? createElement(PersonLink, {
              key: `person-${part.id}`,
              person: part,
              viewer,
              variant: "inline",
            })
          : createElement(ResourceLink, {
              key: `resource-${part.id}`,
              resource: part,
              viewer,
              variant: "inline",
            });
    return index > 0 ? [separator, node] : [node];
  });
  return createElement(Fragment, null, content);
}

export function formatRequestEntityText(
  parts: readonly RequestEntityTextPart[],
  separator = " · ",
) {
  const nonEmptyParts = parts.filter(Boolean);
  const text = nonEmptyParts
    .map((part) =>
      typeof part === "string" ? part : "fullName" in part ? part.fullName : part.name,
    )
    .join(separator);
  return {
    text,
    content: nonEmptyParts.every((part) => typeof part === "string")
      ? text
      : createElement(RequestEntityText, { parts: nonEmptyParts, separator }),
  };
}

export function formatRequestParticipants(author: PersonSummary, beneficiary: PersonSummary) {
  return author.id === beneficiary.id
    ? formatRequestEntityText([author])
    : formatRequestEntityText([author, beneficiary], " → ");
}

interface RawActivityEvent extends Pick<ActivityLogEntry, "id" | "marker" | "title" | "subtitle"> {
  itemId?: number;
  at: string;
}

export function buildRequestActivity(
  detail: RequestDetail,
  locale: Locale,
  t: TranslatorFn,
): ActivityLogEntry[] {
  const events: RawActivityEvent[] = [];

  events.push({
    id: `submitted-${detail.id}`,
    at: detail.createdAt,
    marker: "human",
    title:
      detail.items.length > 0
        ? `${t("requests.activitySent")} · ${formatItemsCountLabel(detail.items.length, locale, t)}`
        : t("requests.activitySent"),
    subtitle: formatRequestParticipants(detail.author, detail.beneficiary).content,
  });

  if (detail.accountStep?.createdAt) {
    events.push({
      id: "account-created",
      at: detail.accountStep.createdAt,
      marker: detail.accountStep.status === "failed" ? "error" : "system",
      title:
        detail.accountStep.status === "failed"
          ? t("requests.nowOnboardingAccountFailed")
          : t("onboarding.stepAccountCreated"),
      subtitle: t("requests.activityAutomatically"),
    });
    if (detail.accountStep.status === "created") {
      events.push({
        id: "account-email-sent",
        at: detail.accountStep.createdAt,
        marker: "system",
        title: t("onboarding.stepEmailSent"),
        subtitle: t("requests.activityAutomatically"),
      });
    }
  }

  if (detail.kind === "offboarding" && detail.offboarding) {
    for (const [accIdx, account] of detail.offboarding.accounts.entries()) {
      const accountKey = account.accountId ?? `${account.system.code}-${accIdx}`;
      const failures =
        account.failures ??
        (account.status === "failed" && account.at
          ? [{ at: account.at, error: account.error ?? ("unknown" as const) }]
          : []);
      for (const [idx, failure] of failures.entries()) {
        events.push({
          id: `offboard-acc-fail-${accountKey}-${idx}`,
          at: failure.at,
          marker: "error",
          title: formatRequestEntityText([
            t("offboarding.activityAccountFailed"),
            account.system.name,
          ]).content,
          subtitle: [
            t("requests.activityAutomatically"),
            account.login ?? "",
            getReasonText(locale, "connector", failure.error),
          ]
            .filter(Boolean)
            .join(" · "),
        });
      }
      if (account.status === "done" && account.at) {
        events.push({
          id: `offboard-acc-done-${accountKey}`,
          at: account.at,
          marker: "system",
          title: formatRequestEntityText([
            t("offboarding.activityAccountDisabled"),
            account.system.name,
          ]).content,
          subtitle: [t("requests.activityAutomatically"), account.login ?? ""]
            .filter(Boolean)
            .join(" · "),
        });
      }
    }

    for (const grant of detail.offboarding.grants) {
      const failures =
        grant.failures ??
        (grant.status === "failed" && grant.at
          ? [{ at: grant.at, error: grant.error ?? ("unknown" as const) }]
          : []);
      for (const [idx, failure] of failures.entries()) {
        const isLatestFailure = grant.status === "failed" && idx === failures.length - 1;
        const readOnlyReason =
          isLatestFailure && grant.errorDetail?.code === "vpn_endpoint_read_only"
            ? getReasonText(locale, "checkWarning", "vpn_endpoint_read_only")
            : undefined;
        const readOnlyText =
          readOnlyReason !== undefined
            ? grant.errorDetail?.source === "snapshot"
              ? t("offboarding.step.vpnReadOnlySnapshot", { reason: readOnlyReason })
              : readOnlyReason
            : undefined;
        events.push({
          id: `offboard-grant-fail-${grant.grantId}-${idx}`,
          at: failure.at,
          marker: "error",
          title: formatRequestEntityText([
            t("offboarding.activityGrantFailed"),
            { id: grant.entitlementId, name: grant.entitlementName },
          ]).content,
          subtitle: [
            t("requests.activityAutomatically"),
            grant.system.name,
            getReasonText(locale, "connector", failure.error),
            readOnlyText ?? "",
          ]
            .filter(Boolean)
            .join(" · "),
        });
      }
      if (grant.status === "revoked" && grant.at) {
        events.push({
          id: `offboard-grant-revoked-${grant.grantId}`,
          at: grant.at,
          marker: "system",
          title: formatRequestEntityText([
            t("offboarding.activityGrantRevoked"),
            { id: grant.entitlementId, name: grant.entitlementName },
          ]).content,
          subtitle: [t("requests.activityAutomatically"), grant.system.name].join(" · "),
        });
      }
    }

    for (const [idx, retry] of detail.offboarding.retries.entries()) {
      events.push({
        id: `offboard-retry-${idx}-${retry.at}`,
        at: retry.at,
        marker: retry.actor ? "human" : "system",
        title: t("offboarding.activityRetried"),
        subtitle: retry.actor
          ? formatRequestEntityText([retry.actor]).content
          : t("requests.activityAutomatically"),
      });
    }

    if (detail.status === "completed" && detail.closedAt) {
      events.push({
        id: `offboard-completed-${detail.id}`,
        at: detail.closedAt,
        marker: "system",
        title: t("offboarding.activityCompleted"),
        subtitle: t("requests.activityAutomatically"),
      });
    }
  }

  for (const item of detail.items) {
    const itemTitle = (key: TranslationKey) =>
      formatRequestEntityText([t(key), item.entitlement]).content;
    for (const [idx, step] of item.timeline.entries()) {
      if (
        step.stage === "submitted" ||
        step.stage === "awaiting_approval" ||
        step.stage === "awaiting_bundle"
      ) {
        continue;
      }
      if (step.stage === "approved" || step.stage === "rejected") {
        const approved = step.stage === "approved";
        const subParts = [
          step.actor,
          step.role ? formatApproverRole(step.role, t) : "",
          t("requests.nowStepOf", { step: step.step, total: item.stepsTotal }),
          step.escalation ? formatEscalationReason(step.escalation, t) : "",
          step.comment ? t("requests.quotedComment", { comment: step.comment }) : "",
        ];
        events.push({
          id: `item-${item.id}-${step.stage}-${step.step}-${idx}`,
          itemId: item.id,
          at: step.at,
          marker: approved ? "human" : "error",
          title: itemTitle(approved ? "requests.activityApproved" : "requests.activityRejected"),
          subtitle: formatRequestEntityText(subParts).content,
        });
      } else if (step.stage === "provisioning" && step.at) {
        events.push({
          id: `item-${item.id}-provisioning-${idx}`,
          itemId: item.id,
          at: step.at,
          marker: "system",
          title: itemTitle(
            item.kind === "level" ? "requests.levelApplying" : "requests.activityGranting",
          ),
          subtitle: [
            t("requests.activityAutomatically"),
            item.entitlement.system.name,
            step.attempts && step.attempts > 0
              ? t("requests.grantAttempt", { count: step.attempts })
              : "",
            step.reason ? getReasonText(locale, "connector", step.reason) : "",
          ]
            .filter(Boolean)
            .join(" · "),
        });
      } else if (step.stage === "provisioned") {
        events.push({
          id: `item-${item.id}-provisioned-${idx}`,
          itemId: item.id,
          at: step.at,
          marker: "system",
          title: itemTitle(
            item.kind === "level" ? "requests.levelApplied" : "requests.activityGranted",
          ),
          subtitle: [
            t("requests.activityAutomatically"),
            item.entitlement.system.name,
            step.outcome ? formatGrantOutcome(step.outcome, t) : "",
            item.requestedUntil
              ? t("requests.activeUntil", { date: formatUtcDate(item.requestedUntil, locale) })
              : t("common.noExpiry"),
          ]
            .filter(Boolean)
            .join(" · "),
        });
      } else if (step.stage === "failed" && step.at) {
        events.push({
          id: `item-${item.id}-failed-${idx}`,
          itemId: item.id,
          at: step.at,
          marker: "error",
          title: itemTitle("requests.activityFailed"),
          subtitle: [
            t("requests.activityAutomatically"),
            item.entitlement.system.name,
            getReasonText(locale, "connector", step.reason),
            step.attempts && step.attempts > 0 ? formatAttemptsCount(step.attempts, locale, t) : "",
          ]
            .filter(Boolean)
            .join(" · "),
        });
      } else if (step.stage === "cancelled") {
        const reasonText = getCancelReasonText(step.reason, locale);
        const actorLabel =
          step.reason === "author_cancelled" ? detail.author : t("requests.activityAutomatically");
        const subParts = [
          actorLabel,
          reasonText,
          step.comment ? t("requests.quotedComment", { comment: step.comment }) : "",
        ];
        events.push({
          id: `item-${item.id}-cancelled-${idx}`,
          itemId: item.id,
          at: step.at ?? detail.createdAt,
          marker: step.reason === "author_cancelled" ? "human" : "system",
          title: itemTitle("requests.activityCancelled"),
          subtitle: formatRequestEntityText(subParts).content,
        });
      }
    }
  }

  const lastTimeByItem = new Map<number, number>();
  return events
    .map((event) => {
      let time = Date.parse(event.at);
      if (event.itemId !== undefined) {
        // A task can inherit the transaction start time, earlier than its decision.
        time = Math.max(time, lastTimeByItem.get(event.itemId) ?? Date.parse(detail.createdAt));
        lastTimeByItem.set(event.itemId, time);
      }
      return { event, time };
    })
    .reverse()
    .sort((a, b) => b.time - a.time)
    .map(({ event }) => ({
      id: event.id,
      timeLabel: formatDateTime(event.at, locale),
      marker: event.marker,
      title: event.title,
      subtitle: event.subtitle,
    }));
}
