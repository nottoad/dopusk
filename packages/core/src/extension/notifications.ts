import type { DB } from "@dopusk/db";
import type { Transaction } from "kysely";
import type { AwaitingApprovalEvent } from "../requests/notifications";

export type ExtensionNotifierEvent =
  | AwaitingApprovalEvent
  | {
      event: "grant.expiry_reminder";
      dedupeKey: string;
      recipientId: number;
      recipients: readonly number[];
      payload: {
        grantId: number;
        resource: string;
        holderName: string;
        daysRemaining: number;
        expiresAt: string;
      };
    }
  | {
      event: "extension.cancelled_grant_revoked" | "item.cancelled_grant_revoked";
      dedupeKey: string;
      recipientId: number;
      recipients: readonly number[];
      payload: { requestId: number; resource: string; cancelledAt: string };
    };

export type ExtensionNotifier = (
  trx: Transaction<DB>,
  event: ExtensionNotifierEvent,
) => Promise<unknown>;
