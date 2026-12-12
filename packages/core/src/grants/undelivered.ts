import type { DB } from "@dopusk/db";
import type { Transaction } from "kysely";
import {
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
  type AuditReceipt,
  type RecordAuditInput,
} from "../audit";
import { recalculateRequestStatuses } from "../catalog/request-status";

export type UndeliveredCancelReason = "grant_revoked" | "offboarding" | "term_passed";

export interface UndeliveredItemsContext {
  now: Date;
  record: (input: RecordAuditInput) => Promise<AuditReceipt>;
  comment?: string;
  // Limits the cancellation to these items, those of released sources of a grant that goes on.
  itemIds?: readonly string[];
}

const UNDELIVERED_ITEM_STATUSES = ["approved", "failed"] as const;

// A grant withdrawn before it was granted would leave its request item `approved` (or `failed`,
// when offboarding closes a failed grant) and the request open forever. The caller holds the grant locks; requests are locked before
// items, the order a decision and an author cancellation take.
export async function cancelUndeliveredItems(
  trx: Transaction<DB>,
  grantIds: readonly string[],
  reason: UndeliveredCancelReason,
  context: UndeliveredItemsContext,
): Promise<void> {
  if (grantIds.length === 0) {
    return;
  }
  const candidates = await trx
    .selectFrom("request_item")
    .innerJoin("access_grant", (join) =>
      join.on((eb) =>
        eb.or([
          eb("access_grant.request_item_id", "=", eb.ref("request_item.id")),
          eb.exists(
            eb
              .selectFrom("access_grant_source")
              .select("access_grant_source.id")
              .whereRef("access_grant_source.grant_id", "=", "access_grant.id")
              .whereRef("access_grant_source.request_item_id", "=", "request_item.id"),
          ),
          eb.and([
            eb("request_item.grant_id", "=", eb.ref("access_grant.id")),
            eb("request_item.kind", "=", "level"),
            eb("request_item.status", "=", "approved"),
          ]),
        ]),
      ),
    )
    .innerJoin("entitlement", "entitlement.id", "request_item.entitlement_id")
    .select((eb) => [
      "request_item.id",
      "request_item.request_id",
      eb.ref("access_grant.id").as("grant_id"),
      eb.ref("entitlement.name").as("entitlement_name"),
    ])
    .where("access_grant.id", "in", grantIds)
    .where("request_item.status", "in", UNDELIVERED_ITEM_STATUSES)
    .$if(context.itemIds !== undefined, (qb) =>
      qb.where("request_item.id", "in", context.itemIds ?? []),
    )
    .orderBy("request_item.id", "asc")
    .execute();
  if (candidates.length === 0) {
    return;
  }

  await trx
    .selectFrom("request")
    .select("id")
    .where("id", "in", [...new Set(candidates.map((row) => row.request_id))])
    .orderBy("id", "asc")
    .forUpdate()
    .execute();

  const cancelled = await trx
    .updateTable("request_item")
    .set({ status: "cancelled", cancel_reason: reason })
    .where(
      "id",
      "in",
      candidates.map((row) => row.id),
    )
    .where("status", "in", UNDELIVERED_ITEM_STATUSES)
    .returning(["id", "request_id"])
    .execute();
  if (cancelled.length === 0) {
    return;
  }
  await recalculateRequestStatuses(
    trx,
    cancelled.map((item) => item.request_id),
    context.now,
  );

  const cancelledIds = new Set(cancelled.map((item) => item.id));
  for (const item of candidates) {
    if (!cancelledIds.has(item.id)) {
      continue;
    }
    await context.record({
      action: AUDIT_ACTION.REQUEST_ITEM_CANCELLED,
      objectType: AUDIT_OBJECT_TYPE.REQUEST_ITEM,
      objectId: Number(item.id),
      details: {
        requestId: Number(item.request_id),
        entitlementName: item.entitlement_name,
        grantId: Number(item.grant_id),
        reason,
        ...(context.comment !== undefined ? { comment: context.comment } : {}),
      },
    });
  }
}
