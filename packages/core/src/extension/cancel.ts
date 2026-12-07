import type { DB, DopuskDatabase } from "@dopusk/db";
import type { Transaction } from "kysely";
import {
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
  type AuditReceipt,
  type RecordAuditInput,
} from "../audit";
import { recalculateRequestStatuses } from "../catalog/request-status";
import type { ExtensionNotifier } from "./notifications";

export interface CancelExtensionsContext {
  now: Date;
  notify?: ExtensionNotifier;
  record: (input: RecordAuditInput) => Promise<AuditReceipt>;
}

export interface CancelledExtension {
  itemId: string;
  receipt: AuditReceipt;
}

// Another transaction holds an open change of the grant and may roll back.
export class ExtensionBusyError extends Error {
  readonly requestIds: readonly string[];
  readonly itemIds: readonly string[];

  constructor(requestIds: readonly string[], itemIds: readonly string[]) {
    super("An open change of the grant is held by another transaction");
    this.name = "ExtensionBusyError";
    this.requestIds = requestIds;
    this.itemIds = itemIds;
  }
}

// Cancels every open change of one grant inside the caller's transaction, which
// holds the grant lock. A decision locks request, item, then grant, so waiting here for its rows
// would close a lock cycle: they are taken with SKIP LOCKED instead, and a held one throws
// ExtensionBusyError, rolling the caller back. `waitForExtensionHolders` waits for the holder.
export async function cancelPendingGrantChanges(
  trx: Transaction<DB>,
  grantId: string,
  context: CancelExtensionsContext,
): Promise<CancelledExtension[]> {
  const pending = await trx
    .selectFrom("request_item")
    .select(["id", "request_id"])
    .where("grant_id", "=", grantId)
    .where("status", "in", ["pending", "approved"])
    .execute();
  if (pending.length === 0) {
    return [];
  }

  const requestIds = [...new Set(pending.map((row) => row.request_id))];
  const lockedRequests = await trx
    .selectFrom("request")
    .select("id")
    .where("id", "in", requestIds)
    .forUpdate()
    .skipLocked()
    .execute();
  const lockedRequestIds = new Set(lockedRequests.map((row) => row.id));
  const busyRequestIds = requestIds.filter((id) => !lockedRequestIds.has(id));
  if (busyRequestIds.length > 0) {
    throw new ExtensionBusyError(busyRequestIds, []);
  }

  const lockedItems = await trx
    .selectFrom("request_item")
    .innerJoin("entitlement", "entitlement.id", "request_item.entitlement_id")
    .innerJoin("request", "request.id", "request_item.request_id")
    .select((eb) => [
      "request_item.id",
      "request_item.request_id",
      "request_item.status",
      "request_item.kind",
      "request.beneficiary_id",
      "request.author_id",
      eb.ref("entitlement.name").as("resource"),
    ])
    .where(
      "request_item.id",
      "in",
      pending.map((row) => row.id),
    )
    .forUpdate("request_item")
    .skipLocked()
    .execute();
  const lockedItemIds = new Set(lockedItems.map((row) => row.id));
  const busyItemIds = pending.map((row) => row.id).filter((id) => !lockedItemIds.has(id));
  if (busyItemIds.length > 0) {
    throw new ExtensionBusyError([], busyItemIds);
  }
  // An item closed by a transaction that committed after the first read stays as it is.
  const items = lockedItems.filter(
    (item) => item.status === "pending" || item.status === "approved",
  );
  if (items.length === 0) {
    return [];
  }

  const cancelledAt = context.now.toISOString();
  await trx
    .updateTable("request_item")
    .set({ status: "cancelled", cancel_reason: "grant_revoked" })
    .where(
      "id",
      "in",
      items.map((item) => item.id),
    )
    .execute();
  await recalculateRequestStatuses(
    trx,
    items.map((item) => item.request_id),
    context.now,
  );

  const cancelled: CancelledExtension[] = [];
  for (const item of items) {
    const event =
      item.kind === "extension"
        ? "extension.cancelled_grant_revoked"
        : "item.cancelled_grant_revoked";
    await context.notify?.(trx, {
      event,
      dedupeKey: `${event}:${item.id}`,
      recipientId: Number(item.author_id),
      recipients: [...new Set([Number(item.author_id), Number(item.beneficiary_id)])],
      payload: {
        requestId: Number(item.request_id),
        resource: item.resource,
        cancelledAt,
      },
    });
    cancelled.push({
      itemId: item.id,
      receipt: await context.record({
        action: AUDIT_ACTION.REQUEST_ITEM_CANCELLED,
        objectType: AUDIT_OBJECT_TYPE.REQUEST_ITEM,
        objectId: Number(item.id),
        details: {
          requestId: Number(item.request_id),
          entitlementName: item.resource,
          grantId: Number(grantId),
          reason: "grant_revoked",
        },
      }),
    });
  }
  return cancelled;
}

// Returns once the transactions that held the rows of `busy` have ended. Each row is waited for
// by its own statement outside a transaction, so the wait holds no other lock and closes no cycle.
export async function waitForExtensionHolders(
  db: DopuskDatabase,
  busy: ExtensionBusyError,
): Promise<void> {
  for (const id of busy.requestIds) {
    await db.selectFrom("request").select("id").where("id", "=", id).forUpdate().execute();
  }
  for (const id of busy.itemIds) {
    await db.selectFrom("request_item").select("id").where("id", "=", id).forUpdate().execute();
  }
}
