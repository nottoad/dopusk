import type { DB } from "@dopusk/db";
import type { Transaction } from "kysely";
import type { ApprovalNotifierEvent } from "../approvals/notifications";
import { resolveApproversForItems } from "../approvals/pool";
import type { Clock } from "../clock";

export type RequestNotifierEvent =
  | Extract<ApprovalNotifierEvent, { event: "item.approved" }>
  | {
      event: "request.awaiting_approval";
      dedupeKey: string;
      recipients: readonly number[];
      payload: {
        requestId: number;
        resource: string;
        requesterName: string;
        expiresAt: string | null;
        step: 1 | 2;
        totalSteps: 1 | 2;
      };
    }
  | {
      event: "request.for_recipient";
      dedupeKey: string;
      recipientId: number;
      recipients: readonly number[];
      payload: {
        requestId: number;
        resource: string;
        requesterName: string;
        expiresAt: string | null;
        requestedAt: string;
      };
    }
  | {
      event: "item.cancelled_by_requester";
      dedupeKey: string;
      recipientId?: number;
      recipients: readonly number[];
      payload: { requestId: number; resource: string; requesterName: string; cancelledAt: string };
    }
  | {
      event: "request.auto_cancelled";
      dedupeKey: string;
      recipientId: number;
      recipients: readonly number[];
      payload: { requestId: number; requesterName: string; cancelledAt: string; days: number };
    }
  | {
      event: "request.submitted";
      dedupeKey: string;
      recipients: readonly number[];
      payload: {
        requestId: number;
        resources: string[];
        beneficiaryName: string;
        requestedAt: string;
      };
    };

export type RequestNotifier = (
  trx: Transaction<DB>,
  event: RequestNotifierEvent,
) => Promise<unknown>;

export type AwaitingApprovalEvent = Extract<
  RequestNotifierEvent,
  { event: "request.awaiting_approval" }
>;
export type AwaitingApprovalNotifier = (
  trx: Transaction<DB>,
  event: AwaitingApprovalEvent,
) => Promise<unknown>;

interface NotifiableItem {
  id: string;
  entitlementName: string;
  requestedUntil: Date | null;
  stepsTotal: 1 | 2;
}

function expiryOf(item: NotifiableItem): string | null {
  return item.requestedUntil === null ? null : item.requestedUntil.toISOString();
}

// The channel gets one message per item; each pool gets an email about its own items.
export async function notifyAwaitingApproval(
  trx: Transaction<DB>,
  notify: AwaitingApprovalNotifier,
  request: { id: string; requesterName: string },
  items: readonly NotifiableItem[],
  clock?: Clock,
): Promise<void> {
  const pools = await resolveApproversForItems(
    trx,
    items.map((item) => Number(item.id)),
    { clock },
  );
  for (const item of items) {
    await notify(trx, {
      event: "request.awaiting_approval",
      dedupeKey: `request.awaiting_approval:${item.id}:1`,
      recipients: pools.get(Number(item.id))?.eligiblePersonIds ?? [],
      payload: {
        requestId: Number(request.id),
        resource: item.entitlementName,
        requesterName: request.requesterName,
        expiresAt: expiryOf(item),
        step: 1,
        totalSteps: item.stepsTotal,
      },
    });
  }
}

export async function notifyRecipient(
  trx: Transaction<DB>,
  notify: RequestNotifier,
  request: { id: string; beneficiaryId: number; requesterName: string },
  items: readonly NotifiableItem[],
  requestedAt: Date,
): Promise<void> {
  for (const item of items) {
    await notify(trx, {
      event: "request.for_recipient",
      dedupeKey: `request.for_recipient:${item.id}`,
      recipientId: request.beneficiaryId,
      recipients: [request.beneficiaryId],
      payload: {
        requestId: Number(request.id),
        resource: item.entitlementName,
        requesterName: request.requesterName,
        expiresAt: expiryOf(item),
        requestedAt: requestedAt.toISOString(),
      },
    });
  }
}

export async function notifyItemCancelledByRequester(
  trx: Transaction<DB>,
  notify: RequestNotifier,
  context: {
    requestId: number;
    requesterName: string;
    beneficiaryId: number;
    isSelfRequest: boolean;
    cancelledAt: Date;
  },
  items: readonly Pick<NotifiableItem, "id" | "entitlementName">[],
): Promise<void> {
  for (const item of items) {
    await notify(trx, {
      event: "item.cancelled_by_requester",
      dedupeKey: `item.cancelled_by_requester:${item.id}`,
      ...(!context.isSelfRequest ? { recipientId: context.beneficiaryId } : {}),
      recipients: context.isSelfRequest ? [] : [context.beneficiaryId],
      payload: {
        requestId: context.requestId,
        resource: item.entitlementName,
        requesterName: context.requesterName,
        cancelledAt: context.cancelledAt.toISOString(),
      },
    });
  }
}

export async function notifyAutoCancelled(
  trx: Transaction<DB>,
  notify: RequestNotifier,
  event: {
    requestId: number;
    requesterId: number;
    requesterName: string;
    cancelledAt: Date;
    days: number;
  },
): Promise<void> {
  await notify(trx, {
    event: "request.auto_cancelled",
    dedupeKey: `request.auto_cancelled:${event.requestId}`,
    recipientId: event.requesterId,
    recipients: [event.requesterId],
    payload: {
      requestId: event.requestId,
      requesterName: event.requesterName,
      cancelledAt: event.cancelledAt.toISOString(),
      days: event.days,
    },
  });
}

export async function notifySubmitted(
  trx: Transaction<DB>,
  notify: RequestNotifier,
  request: {
    id: string;
    authorId: number;
    beneficiaryName: string;
    resources: string[];
    requestedAt: Date;
  },
): Promise<void> {
  await notify(trx, {
    event: "request.submitted",
    dedupeKey: `request.submitted:${request.id}`,
    recipients: [request.authorId],
    payload: {
      requestId: Number(request.id),
      resources: request.resources,
      beneficiaryName: request.beneficiaryName,
      requestedAt: request.requestedAt.toISOString(),
    },
  });
}
