import type { SystemConfig } from "@dopusk/config";
import type { CancelReason } from "@dopusk/contract";
import type { DB, RequestItem } from "@dopusk/db";
import type { Selectable, Transaction } from "kysely";
import {
  type ApprovalNotifier,
  notifyItemApproved,
  notifyItemRejected,
  notifyStep2AwaitingApproval,
} from "../approvals/notifications";
import {
  bundleItemContexts,
  loadActiveAdmins,
  loadActiveOwnersByEntitlement,
  resolveItemStepPool,
} from "../approvals/pool";
import {
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
  type AuditReceipt,
  type RecordAuditInput,
} from "../audit";
import { recalculateRequestStatuses } from "../catalog/request-status";
import { asApprovalClass, asApprovals } from "../catalog/service";
import type { Clock } from "../clock";
import { AppError } from "../errors";
import type { SourcesContext } from "../grants/sources";
import type { OutboxService } from "../outbox";
import type { Caller, RequestPrincipal, RequestRow } from "../requests/common";
import { assertCanReadRequest, stepsTotalOf } from "../requests/read";
import { getSettings } from "../settings";
import { extendBundleGrantTerm } from "./extend";
import { activateBundle } from "./grants";

type ItemRow = Selectable<RequestItem>;

export interface BundleDecisionContext {
  trx: Transaction<DB>;
  record: (input: RecordAuditInput) => Promise<AuditReceipt>;
  clock: Clock;
  outbox: OutboxService;
  notify: ApprovalNotifier;
  systems?: readonly SystemConfig[];
}

export interface BundleDecision {
  request: RequestRow;
  itemId: string;
  principal: RequestPrincipal;
  caller: Caller;
  decision: "approved" | "rejected";
  comment?: string;
}

interface DecidedItem {
  item: ItemRow;
  name: string;
  step: 1 | 2;
  stepsTotal: 1 | 2;
  escalationReason?: "no_other_owner";
}

function alreadyDecided(personName: string): AppError {
  return new AppError("conflict", "Item already has a decision", {
    reason: "already_decided",
    person: personName,
  });
}

function participantIds(request: RequestRow): number[] {
  return [...new Set([Number(request.author_id), Number(request.beneficiary_id)])];
}

// One decision on an item of an access package request decides every pending item of the request
// whose current step the caller may decide. The package is granted, or its term extended, in the
// same transaction once every item has passed its steps; a rejection closes the other items.
export async function decideBundleRequest(
  ctx: BundleDecisionContext,
  input: BundleDecision,
): Promise<{ step: 1 | 2; decidedItemIds: string[]; receipts: AuditReceipt[] }> {
  const { trx, clock } = ctx;
  const { request, principal } = input;
  const now = clock.now();
  const items = await trx
    .selectFrom("request_item")
    .selectAll()
    .where("request_id", "=", request.id)
    .orderBy("id", "asc")
    .forUpdate()
    .execute();
  const target = items.find((item) => item.id === input.itemId);
  if (!target) {
    throw new AppError("not_found", "Request item not found");
  }
  await assertCanReadRequest(trx, request, input.caller);

  const approvals = await trx
    .selectFrom("approval")
    .innerJoin("person", "person.id", "approval.approver_id")
    .select([
      "approval.request_item_id",
      "approval.step",
      "approval.approver_id",
      "approval.decision",
      "person.full_name",
    ])
    .where(
      "approval.request_item_id",
      "in",
      items.map((item) => item.id),
    )
    .orderBy("approval.step", "asc")
    .execute();
  if (target.status !== "pending") {
    const latest = approvals.filter((row) => row.request_item_id === target.id).at(-1);
    if (latest) {
      throw alreadyDecided(latest.full_name);
    }
    throw new AppError("conflict", "Item is no longer pending", { reason: "item_not_pending" });
  }
  const beneficiaryRow = await trx
    .selectFrom("person")
    .select("owner_id")
    .where("id", "=", request.beneficiary_id)
    .executeTakeFirst();
  const beneficiaryOwnerId = beneficiaryRow?.owner_id ?? null;
  const actorId = String(principal.personId);
  if (
    request.author_id === actorId ||
    request.beneficiary_id === actorId ||
    beneficiaryOwnerId === actorId
  ) {
    throw new AppError("forbidden", "Cannot decide your own request", { reason: "own_request" });
  }
  if (approvals.some((row) => row.approver_id === actorId)) {
    throw new AppError("forbidden", "Approver already decided an item of this access package", {
      reason: "previous_step_approver",
    });
  }

  const entitlements = new Map(
    (
      await trx
        .selectFrom("entitlement")
        .selectAll()
        .where("id", "in", [...new Set(items.map((item) => item.entitlement_id))])
        .execute()
    ).map((row) => [row.id, row]),
  );
  const entitlementOf = (item: ItemRow) => {
    const entitlement = entitlements.get(item.entitlement_id);
    if (!entitlement) {
      throw new AppError("internal", "Access item of the request not found");
    }
    return entitlement;
  };
  const [settings, admins, owners] = await Promise.all([
    getSettings(trx),
    loadActiveAdmins(trx, now),
    loadActiveOwnersByEntitlement(trx, [...entitlements.values()]),
  ]);
  const stepsTotalOfItem = (item: ItemRow) =>
    stepsTotalOf({ ...entitlementOf(item), peer_approval: item.peer_approval }, settings);
  const approvalsOf = (item: ItemRow) =>
    approvals
      .filter((row) => row.request_item_id === item.id)
      .map((row) => ({ step: row.step, approver_id: row.approver_id, decision: row.decision }));
  const contexts = bundleItemContexts(
    items.map((item) => ({
      id: item.id,
      status: item.status,
      stepsTotal: stepsTotalOfItem(item),
      approvals: approvalsOf(item),
    })),
  );

  const pending = items.filter((item) => item.status === "pending");
  const decided: DecidedItem[] = [];
  let targetRefusal: AppError | undefined;
  for (const item of pending) {
    const entitlement = entitlementOf(item);
    const approvalClass = asApprovalClass(entitlement.approval_class);
    const resolution = resolveItemStepPool({
      itemId: Number(item.id),
      status: "pending",
      approvalClass,
      peerApproval: item.peer_approval,
      approvalsRequired: asApprovals(entitlement.approvals_required),
      settings,
      authorId: request.author_id,
      beneficiaryId: request.beneficiary_id,
      beneficiaryOwnerId,
      priorApprovals: approvalsOf(item),
      owners: owners.get(entitlement.id)?.owners ?? [],
      systemOwners: owners.get(entitlement.id)?.systemOwners ?? [],
      admins,
      ...contexts.get(item.id),
    });
    let refusal: AppError | undefined;
    if (principal.kind === "agent" && approvalClass !== "standard") {
      refusal = new AppError("forbidden", "Agent decision is outside the approval policy", {
        reason: "not_eligible",
      });
    } else if (resolution.step === undefined && !resolution.approvers?.noApprover) {
      refusal = new AppError("conflict", "Item has no pending approval step", {
        reason: "no_pending_step",
      });
    } else if (!resolution.eligiblePersonIds.includes(principal.personId)) {
      refusal = new AppError("forbidden", "You are not eligible to decide this item", {
        reason: "not_eligible",
      });
    }
    if (refusal) {
      if (item.id === target.id) {
        targetRefusal = refusal;
      }
      continue;
    }
    decided.push({
      item,
      name: entitlement.name,
      step: resolution.step ?? 2,
      stepsTotal: resolution.stepsTotal,
      ...(resolution.approvers?.escalationReason
        ? { escalationReason: resolution.approvers.escalationReason }
        : {}),
    });
  }
  if (targetRefusal) {
    throw targetRefusal;
  }
  const step = decided.find((entry) => entry.item.id === target.id)?.step ?? 1;
  const receipts: AuditReceipt[] = [];
  const decidedIds = new Set(decided.map((entry) => entry.item.id));
  const approverName =
    (
      await trx
        .selectFrom("person")
        .select("full_name")
        .where("id", "=", actorId)
        .executeTakeFirst()
    )?.full_name ?? principal.login;

  const cancel = async (rows: readonly ItemRow[], reason: CancelReason) => {
    if (rows.length === 0) {
      return;
    }
    await trx
      .updateTable("request_item")
      .set({ status: "cancelled", cancel_reason: reason })
      .where(
        "id",
        "in",
        rows.map((row) => row.id),
      )
      .execute();
    for (const row of rows) {
      receipts.push(
        await ctx.record({
          action: AUDIT_ACTION.REQUEST_ITEM_CANCELLED,
          objectType: AUDIT_OBJECT_TYPE.REQUEST_ITEM,
          objectId: Number(row.id),
          details: {
            requestId: Number(request.id),
            entitlementName: entitlementOf(row).name,
            reason,
          },
        }),
      );
    }
  };
  const recordDecision = async (entry: DecidedItem, grantId?: string) => {
    receipts.push(
      await ctx.record({
        action: AUDIT_ACTION.DECISION_RECORDED,
        objectType: AUDIT_OBJECT_TYPE.REQUEST_ITEM,
        objectId: Number(entry.item.id),
        details: {
          requestId: Number(request.id),
          entitlementName: entry.name,
          bundleId: Number(request.bundle_id),
          ...(grantId !== undefined ? { grantId: Number(grantId) } : {}),
          step: entry.step,
          stepsTotal: entry.stepsTotal,
          decision: input.decision,
          ...(entry.escalationReason ? { escalationReason: entry.escalationReason } : {}),
          ...(input.comment !== undefined ? { comment: input.comment } : {}),
        },
      }),
    );
  };
  const insertApprovals = async (decision: "approved" | "rejected") => {
    await trx
      .insertInto("approval")
      .values(
        decided.map((entry) => ({
          request_item_id: entry.item.id,
          step: entry.step,
          approver_id: actorId,
          decision,
          comment: input.comment ?? null,
          decided_at: now,
        })),
      )
      .execute();
  };

  if (input.decision === "rejected") {
    await insertApprovals("rejected");
    await trx
      .updateTable("request_item")
      .set({ status: "rejected" })
      .where("id", "in", [...decidedIds])
      .execute();
    for (const entry of decided) {
      await recordDecision(entry);
    }
    await cancel(
      pending.filter((item) => !decidedIds.has(item.id)),
      "bundle_closed",
    );
    await recalculateRequestStatuses(trx, [request.id], now);
    for (const entry of decided) {
      await notifyItemRejected(trx, ctx.notify, {
        requestId: Number(request.id),
        itemId: Number(entry.item.id),
        recipientId: Number(request.author_id),
        recipients: participantIds(request),
        resource: entry.name,
        approverName,
        decidedAt: now,
        comment: input.comment ?? "",
      });
    }
    return { step, decidedItemIds: [...decidedIds], receipts };
  }

  const extension = target.kind === "extension";
  const bundleGrant = extension
    ? await trx
        .selectFrom("bundle_grant")
        .selectAll()
        .where("person_id", "=", request.beneficiary_id)
        .where("bundle_id", "=", String(request.bundle_id))
        .where("status", "=", "active")
        .forUpdate()
        .executeTakeFirst()
    : undefined;
  // An extension of a package that is no longer active, or whose term has passed before the expiry
  // job revoked it, is cancelled instead of collecting approvals.
  if (
    extension &&
    (!bundleGrant || (bundleGrant.expires_at !== null && bundleGrant.expires_at <= now))
  ) {
    await cancel(pending, "grant_revoked");
    await recalculateRequestStatuses(trx, [request.id], now);
    return { step, decidedItemIds: [], receipts };
  }
  const completes = pending.every(
    (item) =>
      approvalsOf(item).filter((row) => row.decision === "approved").length +
        (decidedIds.has(item.id) ? 1 : 0) >=
      stepsTotalOfItem(item),
  );
  if (
    completes &&
    target.requested_until !== null &&
    target.requested_until.getTime() <= now.getTime()
  ) {
    await cancel(pending, "term_passed");
    await recalculateRequestStatuses(trx, [request.id], now);
    return { step, decidedItemIds: [], receipts };
  }

  await insertApprovals("approved");
  const requesterName =
    (
      await trx
        .selectFrom("person")
        .select("full_name")
        .where("id", "=", request.author_id)
        .executeTakeFirst()
    )?.full_name ?? "";
  for (const entry of decided) {
    if (entry.step < entry.stepsTotal) {
      await notifyStep2AwaitingApproval(trx, ctx.notify, {
        requestId: Number(request.id),
        itemId: Number(entry.item.id),
        resource: entry.name,
        requesterName,
        expiresAt: entry.item.requested_until,
        clock,
      });
    }
  }
  if (!completes) {
    for (const entry of decided) {
      await recordDecision(entry);
    }
    return { step, decidedItemIds: [...decidedIds], receipts };
  }

  const sources: SourcesContext = {
    now,
    clock,
    record: async (entry) => {
      const receipt = await ctx.record(entry);
      receipts.push(receipt);
      return receipt;
    },
    outbox: ctx.outbox,
    requestedBy: principal.personId,
    systems: ctx.systems,
  };
  const grantIdByItem = new Map<string, string>();
  if (bundleGrant) {
    await extendBundleGrantTerm(trx, bundleGrant, pending, sources);
    for (const item of pending) {
      if (item.grant_id !== null) grantIdByItem.set(item.id, item.grant_id);
    }
  } else {
    await trx
      .updateTable("request_item")
      .set({ status: "approved" })
      .where(
        "id",
        "in",
        pending.map((item) => item.id),
      )
      .execute();
    const activation = await activateBundle(
      trx,
      {
        requestId: request.id,
        personId: request.beneficiary_id,
        bundleId: String(request.bundle_id),
        expiresAt: target.requested_until,
        components: pending.map((item) => ({
          entitlementId: item.entitlement_id,
          requestItemId: item.id,
          level: item.level,
        })),
      },
      sources,
    );
    const itemByEntitlement = new Map(pending.map((item) => [item.entitlement_id, item.id]));
    const applied: string[] = [];
    for (const component of activation.components) {
      const itemId = itemByEntitlement.get(component.entitlementId);
      if (itemId === undefined) continue;
      grantIdByItem.set(itemId, component.grantId);
      // An access already active holds the package at once; a new or pending grant marks its item
      // when the connector answers.
      if (component.status === "active") applied.push(itemId);
    }
    if (applied.length > 0) {
      await trx
        .updateTable("request_item")
        .set({ status: "provisioned" })
        .where("id", "in", applied)
        .execute();
    }
  }
  for (const entry of decided) {
    await recordDecision(entry, grantIdByItem.get(entry.item.id));
  }
  await recalculateRequestStatuses(trx, [request.id], now);
  for (const item of pending) {
    await notifyItemApproved(trx, ctx.notify, {
      requestId: Number(request.id),
      itemId: Number(item.id),
      recipientId: Number(request.author_id),
      recipients: participantIds(request),
      resource: entitlementOf(item).name,
      approverName,
      decidedAt: now,
    });
  }
  return { step, decidedItemIds: [...decidedIds], receipts };
}
