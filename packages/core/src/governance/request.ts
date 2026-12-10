import type { GovernancePending, ReconcileMode } from "@dopusk/contract";
import type { Json } from "@dopusk/db";
import {
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
  type AuditedTransactionContext,
  type AuditReceipt,
} from "../audit";
import type { UserActor } from "../auth";
import { AppError } from "../errors";

export interface GovernanceRequestInput {
  kind: "reconcile_mode" | "system_ceiling" | "member_import";
  entitlementId?: string;
  systemId?: string;
  previousMode?: ReconcileMode;
  targetMode?: ReconcileMode;
  expectedRevision?: number;
  payload: Json;
  summary: Json;
  containsOwnAccount?: boolean;
}

export async function createGovernanceRequest(
  { trx, audit, clock }: AuditedTransactionContext,
  admin: UserActor,
  input: GovernanceRequestInput,
): Promise<{ result: GovernancePending; audit: AuditReceipt }> {
  let request: { id: string };
  try {
    request = await trx
      .insertInto("governance_request")
      .values({
        kind: input.kind,
        status: "pending",
        entitlement_id: input.entitlementId ?? null,
        system_id: input.systemId ?? null,
        previous_mode: input.previousMode ?? null,
        target_mode: input.targetMode ?? null,
        expected_revision: input.expectedRevision ?? null,
        payload: JSON.stringify(input.payload),
        summary: JSON.stringify(input.summary),
        contains_own_account: input.containsOwnAccount ?? false,
        initiated_by: String(admin.personId),
        created_at: clock.now(),
        updated_at: clock.now(),
        decided_by: null,
        decided_at: null,
        decision_note: null,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "23505") {
      throw new AppError("conflict", "A governance request already exists for this target", {
        reason: "already_requested",
      });
    }
    throw error;
  }
  const receipt = await audit({
    action: AUDIT_ACTION.GOVERNANCE_REQUESTED,
    objectType: AUDIT_OBJECT_TYPE.GOVERNANCE_REQUEST,
    objectId: Number(request.id),
    details: {
      kind: input.kind,
      initiatedBy: admin.personId,
      scope: input.summary,
      ...(input.entitlementId ? { entitlementId: Number(input.entitlementId) } : {}),
      ...(input.systemId ? { systemId: Number(input.systemId) } : {}),
      ...(input.previousMode ? { before: input.previousMode } : {}),
      ...(input.targetMode ? { after: input.targetMode } : {}),
      ...(input.containsOwnAccount !== undefined
        ? { containsOwnAccount: input.containsOwnAccount }
        : {}),
    },
  });
  return { result: { status: "pending", requestId: Number(request.id) }, audit: receipt };
}
