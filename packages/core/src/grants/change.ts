import type { DB } from "@dopusk/db";
import type { Transaction } from "kysely";
import {
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
  type AuditReceipt,
  type RecordAuditInput,
} from "../audit";
import type { UserActor } from "../auth";
import { recalculateRequestStatuses } from "../catalog/request-status";
import type { Clock } from "../clock";
import { AppError } from "../errors";
import type { OutboxService } from "../outbox";
import { callerOf } from "../requests/common";
import { type AwaitingApprovalNotifier, notifyAwaitingApproval } from "../requests/notifications";
import { buildRequestDetail } from "../requests/read";

export async function grantChangeAuthority(
  trx: Transaction<DB>,
  actor: UserActor,
  grant: { person_id: string; entitlement_id: string },
  systemId: string,
) {
  const isHolder = grant.person_id === String(actor.personId);
  if (actor.role === "admin") {
    return { isHolder, managesAccess: true, peerApproval: false };
  }

  const personIds = [...new Set([String(actor.personId), grant.person_id])];
  const owners = await trx
    .selectFrom("entitlement_owner")
    .select("person_id")
    .where("entitlement_id", "=", grant.entitlement_id)
    .where("person_id", "in", personIds)
    .union(
      trx
        .selectFrom("system_owner")
        .select("person_id")
        .where("system_id", "=", systemId)
        .where("person_id", "in", personIds),
    )
    .execute();
  const managesAccess = owners.some((owner) => owner.person_id === String(actor.personId));
  return {
    isHolder,
    managesAccess,
    peerApproval:
      managesAccess && !isHolder && owners.some((owner) => owner.person_id === grant.person_id),
  };
}

export async function assertNoOpenGrantChange(
  trx: Transaction<DB>,
  grantId: string,
): Promise<void> {
  const pending = await trx
    .selectFrom("request_item")
    .select(["id", "kind"])
    .where("grant_id", "=", grantId)
    .where("status", "in", ["pending", "approved"])
    .executeTakeFirst();
  if (pending) {
    throw new AppError("conflict", "Grant already has an open change", {
      reason:
        pending.kind === "extension"
          ? "extension_pending"
          : pending.kind === "level"
            ? "level_change_pending"
            : "already_requested",
      grantId: Number(grantId),
      pendingItemId: Number(pending.id),
    });
  }
}

function levelChangeJobKey(grantId: string, itemId: string): string {
  return `sync_grant:${grantId}:level:${itemId}`;
}

export function levelChangeJobItemId(key: string): string | undefined {
  return /^sync_grant:[0-9]+:level:([0-9]+)$/.exec(key)?.[1];
}

export async function enqueueLevelChange(
  trx: Transaction<DB>,
  outbox: OutboxService,
  grantId: string,
  itemId: string,
  requestedBy: number,
) {
  return outbox.enqueue(trx, {
    operation: "sync_grant",
    grantId,
    requestedBy,
    idempotencyKey: levelChangeJobKey(grantId, itemId),
  });
}

export async function submitGrantChange(
  trx: Transaction<DB>,
  input: {
    actor: UserActor;
    grant: {
      id: string;
      person_id: string;
      entitlement_id: string;
      expires_at: Date | null;
      level: string | null;
    };
    entitlementName: string;
    justification: string;
    peerApproval: boolean;
    stepsTotal: 1 | 2;
  } & ({ kind: "level"; level: string; immediate: boolean } | { kind: "revocation" }),
  deps: {
    clock: Clock;
    record: (input: RecordAuditInput) => Promise<AuditReceipt>;
    notify: AwaitingApprovalNotifier;
    outbox: OutboxService;
  },
) {
  await assertNoOpenGrantChange(trx, input.grant.id);
  const now = deps.clock.now();
  const authorId = String(input.actor.personId);
  const request = await trx
    .insertInto("request")
    .values({
      kind: "access",
      author_id: authorId,
      beneficiary_id: input.grant.person_id,
      justification: input.justification,
      created_at: now,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const immediate = input.kind === "level" && input.immediate;
  const item = await trx
    .insertInto("request_item")
    .values({
      request_id: request.id,
      entitlement_id: input.grant.entitlement_id,
      kind: input.kind,
      grant_id: input.grant.id,
      level: input.kind === "level" ? input.level : null,
      requested_until: input.grant.expires_at,
      peer_approval: input.peerApproval,
      status: immediate ? "approved" : "pending",
    })
    .returning("id")
    .executeTakeFirstOrThrow();

  if (immediate) {
    await enqueueLevelChange(trx, deps.outbox, input.grant.id, item.id, input.actor.personId);
    await recalculateRequestStatuses(trx, [request.id], now);
  } else {
    const author = await trx
      .selectFrom("person")
      .select("full_name")
      .where("id", "=", authorId)
      .executeTakeFirstOrThrow();
    await notifyAwaitingApproval(
      trx,
      deps.notify,
      { id: request.id, requesterName: author.full_name },
      [
        {
          id: item.id,
          entitlementName: input.entitlementName,
          requestedUntil: input.grant.expires_at,
          stepsTotal: input.stepsTotal,
        },
      ],
      deps.clock,
    );
  }

  const receipt = await deps.record({
    action: AUDIT_ACTION.REQUEST_SENT,
    objectType: AUDIT_OBJECT_TYPE.REQUEST,
    objectId: Number(request.id),
    details: {
      beneficiaryId: Number(input.grant.person_id),
      items: [
        {
          itemId: Number(item.id),
          kind: input.kind,
          entitlementName: input.entitlementName,
          grantId: Number(input.grant.id),
          ...(input.kind === "level"
            ? { previousLevel: input.grant.level, level: input.level }
            : {}),
          ...(immediate ? { approval: "owner_or_admin_downgrade" } : {}),
        },
      ],
    },
  });
  const result = await buildRequestDetail(
    trx,
    { ...request, status: immediate ? "in_progress" : request.status },
    callerOf(input.actor),
  );
  return { result, audit: receipt };
}
