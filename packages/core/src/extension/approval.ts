import type { ItemDecisionBody, ItemDecisionResponse } from "@dopusk/contract";
import type { DopuskDatabase } from "@dopusk/db";
import type { Actor } from "../actor";
import { type ApprovalNotifier, notifyItemApproved } from "../approvals/notifications";
import {
  type ApprovalDecisionOptions,
  decideRequestItem,
  type ExtensionApprovalHook,
} from "../approvals/service";
import { AUDIT_ACTION, AUDIT_OBJECT_TYPE } from "../audit";
import { recalculateRequestStatuses } from "../catalog/request-status";
import { AppError } from "../errors";
import type { OutboxService } from "../outbox";
import { cancelPendingGrantChanges } from "./cancel";
import type { ExtensionNotifier } from "./notifications";

interface ExtensionHookOptions {
  outbox: OutboxService;
  approvalNotify: ApprovalNotifier;
  extensionNotify: ExtensionNotifier;
}

interface RevokedExtension {
  grantId: number;
  itemId: number;
}

// Approving step of an `extension` item. On the last step the existing grant gets the new
// expiry, no second grant is created. On every step a grant that is no longer `active`, or
// whose expiry has passed before the expiry job revoked it, cancels the item; the conflict
// is raised by the caller once that cancellation has committed. Expiry is judged by the
// clock read after the grant lock is taken: waiting for the lock can outlast the expiry.
function extensionApproval(
  revoked: RevokedExtension[],
  options: ExtensionHookOptions,
): ExtensionApprovalHook {
  return async (trx, ctx, record) => {
    const grant = await trx
      .selectFrom("access_grant")
      .selectAll()
      .where("id", "=", String(ctx.grantId))
      .forUpdate()
      .executeTakeFirst();

    const now = ctx.clock.now();
    if (
      grant?.status !== "active" ||
      (grant.expires_at !== null && grant.expires_at.getTime() <= now.getTime())
    ) {
      revoked.push({ grantId: ctx.grantId, itemId: ctx.itemId });
      const [cancelled] = await cancelPendingGrantChanges(trx, String(ctx.grantId), {
        now,
        notify: options.extensionNotify,
        record,
      });
      if (!cancelled) {
        throw new AppError("internal", "Extension item was not cancelled");
      }
      return cancelled.receipt;
    }
    if (ctx.step < ctx.stepsTotal) {
      return null;
    }
    if (ctx.requestedUntil === null) {
      throw new AppError("internal", "Extension item is missing the new expiry");
    }
    const entitlement = await trx
      .selectFrom("entitlement")
      .innerJoin("target_system", "target_system.id", "entitlement.system_id")
      .select((eb) => [
        "entitlement.id",
        "entitlement.code",
        "entitlement.name",
        eb.ref("target_system.code").as("system_code"),
        eb.ref("target_system.name").as("system_name"),
      ])
      .where("entitlement.id", "=", String(ctx.entitlementId))
      .executeTakeFirstOrThrow();

    const approverId = String(ctx.actor.personId);
    const approver = await trx
      .selectFrom("person")
      .select("full_name")
      .where("id", "=", approverId)
      .executeTakeFirst();
    const approverName = approver?.full_name ?? ctx.actor.login;
    await trx
      .insertInto("approval")
      .values({
        request_item_id: String(ctx.itemId),
        step: ctx.step,
        approver_id: approverId,
        decision: "approved",
        comment: ctx.comment ?? null,
        decided_at: ctx.now,
      })
      .execute();
    await trx
      .updateTable("access_grant")
      .set({ expires_at: ctx.requestedUntil })
      .where("id", "=", grant.id)
      .execute();
    await trx
      .updateTable("request_item")
      .set({ status: "provisioned" })
      .where("id", "=", String(ctx.itemId))
      .execute();
    const task = await options.outbox.enqueue(trx, {
      operation: "sync_grant",
      grantId: grant.id,
      grantStatus: "active",
      expiresAt: ctx.requestedUntil,
      requestedBy: ctx.actor.personId,
    });
    await recalculateRequestStatuses(trx, [String(ctx.requestId)], ctx.now);
    await notifyItemApproved(trx, options.approvalNotify, {
      requestId: ctx.requestId,
      itemId: ctx.itemId,
      recipientId: ctx.beneficiaryId,
      recipients: [ctx.beneficiaryId],
      resource: entitlement.name,
      approverName,
      decidedAt: ctx.now,
    });

    const holder = await trx
      .selectFrom("person")
      .select(["login", "full_name"])
      .where("id", "=", grant.person_id)
      .executeTakeFirstOrThrow();
    return record({
      action: AUDIT_ACTION.GRANT_EXTENDED,
      objectType: AUDIT_OBJECT_TYPE.ACCESS_GRANT,
      objectId: Number(grant.id),
      details: {
        systemCode: entitlement.system_code,
        systemName: entitlement.system_name,
        entitlementId: Number(entitlement.id),
        entitlementCode: entitlement.code,
        entitlementName: entitlement.name,
        personId: Number(grant.person_id),
        personLogin: holder.login,
        personName: holder.full_name,
        requestId: ctx.requestId,
        requestItemId: ctx.itemId,
        previousExpiresAt: grant.expires_at?.toISOString() ?? null,
        expiresAt: ctx.requestedUntil.toISOString(),
        step: ctx.step,
        stepsTotal: ctx.stepsTotal,
        approver: approverName,
        taskId: Number(task.id),
      },
    });
  };
}

// `decideRequestItem` plus the extension branch: `extensionNotify` carries the events
// of the extension module (the approvals notifier is typed to approval events only).
export async function decideRequestItemWithExtension(
  db: DopuskDatabase,
  actor: Actor | null,
  itemId: number,
  body: ItemDecisionBody,
  options: ApprovalDecisionOptions,
  extensionNotify: ExtensionNotifier,
): Promise<ItemDecisionResponse> {
  const revoked: RevokedExtension[] = [];
  const result = await decideRequestItem(db, actor, itemId, body, {
    ...options,
    onExtensionApproved: extensionApproval(revoked, {
      outbox: options.outbox,
      approvalNotify: options.notify,
      extensionNotify,
    }),
  });
  const [item] = revoked;
  if (item) {
    throw new AppError("conflict", "Grant is no longer active", {
      reason: "grant_not_active",
      grantId: item.grantId,
      itemId: item.itemId,
      cancelReason: "grant_revoked",
    });
  }
  return result;
}
