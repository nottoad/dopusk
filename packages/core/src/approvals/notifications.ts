import type { DB } from "@dopusk/db";
import type { Transaction } from "kysely";
import type { Clock } from "../clock";
import { approversOf } from "./pool";

export type ApprovalNotifierEvent =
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
      event: "item.approved";
      dedupeKey: string;
      recipientId: number;
      recipients: readonly number[];
      payload: {
        requestId: number;
        resource: string;
        approverName: string;
        decidedAt: string;
      };
    }
  | {
      event: "item.rejected";
      dedupeKey: string;
      recipientId: number;
      recipients: readonly number[];
      payload: {
        requestId: number;
        resource: string;
        approverName: string;
        decidedAt: string;
        comment: string;
      };
    };

export type ApprovalNotifier = (
  trx: Transaction<DB>,
  event: ApprovalNotifierEvent,
) => Promise<unknown>;

export async function notifyStep2AwaitingApproval(
  trx: Transaction<DB>,
  notify: (
    trx: Transaction<DB>,
    event: Extract<ApprovalNotifierEvent, { event: "request.awaiting_approval" }>,
  ) => Promise<unknown>,
  event: {
    requestId: number;
    itemId: number;
    resource: string;
    requesterName: string;
    expiresAt: Date | null;
    clock?: Clock;
  },
): Promise<void> {
  const pool = await approversOf(trx, event.itemId, { clock: event.clock });
  await notify(trx, {
    event: "request.awaiting_approval",
    dedupeKey: `request.awaiting_approval:${event.itemId}:2`,
    recipients: pool.eligiblePersonIds,
    payload: {
      requestId: event.requestId,
      resource: event.resource,
      requesterName: event.requesterName,
      expiresAt: event.expiresAt === null ? null : event.expiresAt.toISOString(),
      step: 2,
      totalSteps: 2,
    },
  });
}

export async function notifyItemApproved(
  trx: Transaction<DB>,
  notify: (
    trx: Transaction<DB>,
    event: Extract<ApprovalNotifierEvent, { event: "item.approved" }>,
  ) => Promise<unknown>,
  event: {
    requestId: number;
    itemId: number;
    recipientId: number;
    recipients: readonly number[];
    resource: string;
    approverName: string;
    decidedAt: Date;
  },
): Promise<void> {
  await notify(trx, {
    event: "item.approved",
    dedupeKey: `item.approved:${event.itemId}`,
    recipientId: event.recipientId,
    recipients: event.recipients,
    payload: {
      requestId: event.requestId,
      resource: event.resource,
      approverName: event.approverName,
      decidedAt: event.decidedAt.toISOString(),
    },
  });
}

export async function notifyItemRejected(
  trx: Transaction<DB>,
  notify: ApprovalNotifier,
  event: {
    requestId: number;
    itemId: number;
    recipientId: number;
    recipients: readonly number[];
    resource: string;
    approverName: string;
    decidedAt: Date;
    comment: string;
  },
): Promise<void> {
  await notify(trx, {
    event: "item.rejected",
    dedupeKey: `item.rejected:${event.itemId}`,
    recipientId: event.recipientId,
    recipients: event.recipients,
    payload: {
      requestId: event.requestId,
      resource: event.resource,
      approverName: event.approverName,
      decidedAt: event.decidedAt.toISOString(),
      comment: event.comment,
    },
  });
}
