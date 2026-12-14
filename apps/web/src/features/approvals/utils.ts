import type { ApprovalQueueItem, MeResponse } from "@dopusk/contract";
import {
  type Locale,
  selectPlural,
  type TranslationKey,
  type TranslationParams,
} from "@dopusk/i18n";
import { getReasonText } from "@dopusk/i18n/client";
import { z } from "zod";
import { ApiError, getErrorDisplay } from "../../lib/errors";

export type ApprovalsTab = "awaiting" | "decided" | "no_approver";

export type TranslateFn = (key: TranslationKey, params?: TranslationParams) => string;

export interface RequestGroup {
  requestId: number;
  requestCreatedAt: string;
  justification: string;
  bundle?: ApprovalQueueItem["bundle"];
  author: ApprovalQueueItem["author"];
  beneficiary: ApprovalQueueItem["beneficiary"];
  items: ApprovalQueueItem[];
  selectableIds: number[];
  hasOwn: boolean;
}

export function formatRequestNumber(id: number): string {
  return String(id).padStart(4, "0");
}

export function isOwnApprovalItem(item: ApprovalQueueItem, me?: MeResponse): boolean {
  if (item.isOwn) return true;
  if (!me) return false;
  return item.author.id === me.person.id || item.beneficiary.id === me.person.id;
}

export function groupItemsByRequest(
  items: readonly ApprovalQueueItem[],
  me?: MeResponse,
): RequestGroup[] {
  const byRequest = new Map<number, RequestGroup>();

  for (const item of items) {
    let group = byRequest.get(item.requestId);
    if (!group) {
      group = {
        requestId: item.requestId,
        requestCreatedAt: item.requestCreatedAt,
        justification: item.justification,
        bundle: item.bundle,
        author: item.author,
        beneficiary: item.beneficiary,
        items: [],
        selectableIds: [],
        hasOwn: false,
      };
      byRequest.set(item.requestId, group);
    }
    group.items.push(item);
    if (isOwnApprovalItem(item, me)) {
      group.hasOwn = true;
    } else {
      group.selectableIds.push(item.itemId);
    }
  }

  return Array.from(byRequest.values());
}

export function formatElapsedDuration(
  createdAt: string,
  locale: Locale,
  t: TranslateFn,
  nowMs = Date.now(),
): string {
  const createdMs = Date.parse(createdAt);
  if (!Number.isFinite(createdMs)) {
    return t("approvals.waitLessHour");
  }
  const diffHours = Math.max(0, Math.floor((nowMs - createdMs) / 3_600_000));
  if (diffHours < 1) {
    return t("approvals.waitLessHour");
  }
  if (diffHours < 24) {
    return selectPlural(diffHours, locale, {
      one: t("approvals.waitHoursOne", { count: diffHours }),
      few: t("approvals.waitHoursFew", { count: diffHours }),
      many: t("approvals.waitHoursOther", { count: diffHours }),
      other: t("approvals.waitHoursOther", { count: diffHours }),
    });
  }
  const diffDays = Math.max(1, Math.floor(diffHours / 24));
  return selectPlural(diffDays, locale, {
    one: t("approvals.waitDaysOne", { count: diffDays }),
    few: t("approvals.waitDaysFew", { count: diffDays }),
    many: t("approvals.waitDaysOther", { count: diffDays }),
    other: t("approvals.waitDaysOther", { count: diffDays }),
  });
}

export function findOldestTimestamp(items: readonly ApprovalQueueItem[]): string | null {
  let oldest: string | null = null;
  let oldestMs = Number.POSITIVE_INFINITY;
  for (const item of items) {
    const ms = Date.parse(item.requestCreatedAt);
    if (Number.isFinite(ms) && ms < oldestMs) {
      oldestMs = ms;
      oldest = item.requestCreatedAt;
    }
  }
  return oldest;
}

export function resolveConflictMessage(error: unknown, locale: Locale, t: TranslateFn): string {
  if (error instanceof ApiError && error.is("conflict")) {
    const person = error.details?.person;
    if (
      error.reason === "already_decided" &&
      typeof person === "string" &&
      person.trim().length > 0
    ) {
      return getReasonText(locale, "auth", "already_decided", { person: person.trim() });
    }
    if (error.reason !== undefined && error.reason !== "already_decided") {
      return getErrorDisplay(error, locale).description;
    }
    return t("approvals.toastAlreadyDecidedGeneric");
  }
  return getErrorDisplay(error, locale).description;
}

export function createRejectCommentSchema(errorMessage: string) {
  return z.object({
    comment: z.string().trim().min(10, errorMessage),
  });
}

export function extractFormFieldError(errors: readonly unknown[]): string | undefined {
  for (const err of errors) {
    if (typeof err === "string" && err.length > 0) {
      return err;
    }
    if (
      typeof err === "object" &&
      err !== null &&
      "message" in err &&
      typeof (err as { message?: unknown }).message === "string"
    ) {
      return (err as { message: string }).message;
    }
  }
  return undefined;
}
