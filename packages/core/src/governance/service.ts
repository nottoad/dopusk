import { systemClock } from "@dopusk/config";
import {
  type GovernanceDecision,
  type GovernanceList,
  type GovernanceRequest,
  governanceRequestSchema,
  importMembersApplyBodySchema,
  updateEntitlementBodySchema,
  updatePanelSystemBodySchema,
} from "@dopusk/contract";
import type { DB, DopuskDatabase, GovernanceRequest as GovernanceRequestRow } from "@dopusk/db";
import type { Selectable, Transaction } from "kysely";
import type { Actor } from "../actor";
import {
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
  type AuditLogger,
  type AuditReceipt,
  auditedTransaction,
} from "../audit";
import { isUserBanned, requireAdmin, type UserActor } from "../auth";
import { jsonEquals } from "../catalog/external-ref";
import { type CatalogOptions, updateEntitlementInTransaction } from "../catalog/service";
import {
  applyMemberImportInTransaction,
  type MemberImportOptions,
} from "../catalog-import/members";
import { RetryImportWithPeopleError } from "../catalog-import/person-match";
import type { Clock } from "../clock";
import { AppError } from "../errors";
import {
  type PanelSystemsSettings,
  updatePanelSystemInTransaction,
} from "../panel-systems/service";
import { lockSettings } from "../settings/read-key";

type Db = DopuskDatabase | Transaction<DB>;
type RequestRow = Selectable<GovernanceRequestRow>;

export interface GovernanceOptions {
  catalog: CatalogOptions;
  panelSystems: PanelSystemsSettings;
  memberImport: MemberImportOptions;
  clock?: Clock;
  correlationId?: string;
  logger?: AuditLogger;
  secretValues?: readonly string[];
}

function toDto(row: RequestRow, initiatorName: string): GovernanceRequest {
  return governanceRequestSchema.parse({
    id: Number(row.id),
    kind: row.kind,
    status: row.status,
    entitlementId: row.entitlement_id === null ? null : Number(row.entitlement_id),
    systemId: row.system_id === null ? null : Number(row.system_id),
    previousMode: row.previous_mode,
    targetMode: row.target_mode,
    summary: row.summary,
    containsOwnAccount: row.contains_own_account,
    initiatedBy: Number(row.initiated_by),
    initiatorName,
    decidedBy: row.decided_by === null ? null : Number(row.decided_by),
    decidedAt: row.decided_at?.toISOString() ?? null,
    decisionNote: row.decision_note,
    createdAt: row.created_at.toISOString(),
  });
}

async function assertActiveAdmin(trx: Transaction<DB>, admin: UserActor, now: Date): Promise<void> {
  const person = await trx
    .selectFrom("person")
    .select("status")
    .where("id", "=", String(admin.personId))
    .forNoKeyUpdate()
    .executeTakeFirst();
  const user = await trx
    .selectFrom("auth_user")
    .select(["role", "banned", "ban_expires", "person_id"])
    .where("id", "=", admin.userId)
    .forUpdate()
    .executeTakeFirst();
  if (
    !person ||
    person.status === "disabled" ||
    user?.role !== "admin" ||
    user.person_id !== String(admin.personId) ||
    isUserBanned(user.banned, user.ban_expires, now)
  ) {
    throw new AppError("forbidden", "Active administrator required", { reason: "admin_required" });
  }
}

export async function listGovernanceRequests(db: Db, actor: Actor | null): Promise<GovernanceList> {
  requireAdmin(actor);
  const rows = await db
    .selectFrom("governance_request")
    .innerJoin("person as initiator", "initiator.id", "governance_request.initiated_by")
    .selectAll("governance_request")
    .select("initiator.full_name as initiator_name")
    .where("governance_request.status", "=", "pending")
    .orderBy("governance_request.id", "desc")
    .execute();
  return { requests: rows.map((row) => toDto(row, row.initiator_name)) };
}

export async function decideGovernanceRequest(
  db: DopuskDatabase,
  actor: Actor | null,
  id: number,
  decision: "approve" | "reject" | "cancel",
  body: GovernanceDecision,
  options: GovernanceOptions,
): Promise<GovernanceRequest> {
  const admin = requireAdmin(actor);
  const clock = options.clock ?? systemClock;
  const forceLockPersonIds = new Set<string>();
  for (let attempt = 1; attempt <= 10; attempt += 1) {
    try {
      return await auditedTransaction(
        db,
        {
          actor: admin,
          clock,
          correlationId: options.correlationId,
          logger: options.logger,
          secretValues: options.secretValues,
        },
        async (ctx) => {
          const { trx, audit } = ctx;
          await lockSettings(trx);
          const request = await trx
            .selectFrom("governance_request")
            .selectAll()
            .where("id", "=", String(id))
            .forUpdate()
            .executeTakeFirst();
          if (!request) throw new AppError("not_found", "Governance request not found");
          if (request.system_id !== null) {
            await trx
              .selectFrom("target_system")
              .select("id")
              .where("id", "=", request.system_id)
              .forNoKeyUpdate()
              .executeTakeFirstOrThrow();
          }
          const importApproval = decision === "approve" && request.kind === "member_import";
          if (importApproval) forceLockPersonIds.add(String(admin.personId));
          else await assertActiveAdmin(trx, admin, clock.now());
          if (request.status !== "pending")
            throw new AppError("conflict", "Governance request already decided", {
              reason: "already_decided",
            });
          if (decision !== "cancel" && request.initiated_by === String(admin.personId)) {
            throw new AppError("forbidden", "Cannot decide your own governance request", {
              reason: "own_account",
            });
          }
          const receipts: AuditReceipt[] = [];
          if (decision === "approve") {
            const payload = request.payload;
            if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
              throw new AppError("conflict", "Invalid governance request payload");
            }
            if (request.kind === "reconcile_mode" && request.entitlement_id !== null) {
              const input = updateEntitlementBodySchema.safeParse(payload.input);
              if (
                !input.success ||
                input.data.revision !== request.expected_revision ||
                input.data.reconcileMode !== request.target_mode
              ) {
                throw new AppError("conflict", "Invalid governance request payload");
              }
              const current = await trx
                .selectFrom("entitlement")
                .select(["reconcile_mode", "revision", "system_id", "external_ref"])
                .where("id", "=", request.entitlement_id)
                .forUpdate()
                .executeTakeFirst();
              if (
                !current ||
                current.reconcile_mode !== request.previous_mode ||
                current.system_id !== payload.systemId ||
                !Object.hasOwn(payload, "externalRef") ||
                !jsonEquals(current.external_ref, payload.externalRef)
              ) {
                throw new AppError("conflict", "Governance request is stale", {
                  reason: "stale_revision",
                });
              }
              const applied = await updateEntitlementInTransaction(
                ctx,
                admin,
                Number(request.entitlement_id),
                { revision: current.revision, reconcileMode: input.data.reconcileMode },
                options.catalog,
                true,
              );
              if ("requestId" in applied.result)
                throw new AppError("internal", "Approved request remained pending");
              receipts.push(applied.audit);
            } else if (request.kind === "system_ceiling" && request.system_id !== null) {
              const input = updatePanelSystemBodySchema.safeParse(payload.input);
              if (
                !input.success ||
                input.data.reconcileCeiling !== request.target_mode ||
                (request.previous_mode !== "off" && request.previous_mode !== "observe")
              ) {
                throw new AppError("conflict", "Invalid governance request payload");
              }
              const applied = await updatePanelSystemInTransaction(
                ctx,
                admin,
                options.panelSystems,
                Number(request.system_id),
                input.data,
                options,
                true,
                request.previous_mode,
                payload.target,
              );
              if ("requestId" in applied.result)
                throw new AppError("internal", "Approved request remained pending");
              receipts.push(applied.audit);
            } else if (request.kind === "member_import" && request.system_id !== null) {
              const input = importMembersApplyBodySchema.safeParse(payload);
              if (
                !input.success ||
                typeof payload.fingerprint !== "string" ||
                !/^[a-f0-9]{64}$/.test(payload.fingerprint)
              ) {
                throw new AppError("conflict", "Invalid governance request payload");
              }
              const applied = await applyMemberImportInTransaction(
                ctx,
                admin,
                input.data.entitlementIds,
                {
                  ...options.memberImport,
                  createPossibleDuplicates: input.data.createPossibleDuplicates,
                },
                forceLockPersonIds,
                payload.fingerprint,
                payload.plan,
              );
              await assertActiveAdmin(trx, admin, clock.now());
              if ("requestId" in applied.result || !("audits" in applied))
                throw new AppError("internal", "Approved import remained pending");
              receipts.push(...applied.audits);
            } else {
              throw new AppError("conflict", "Unsupported governance request");
            }
          }
          const status =
            decision === "approve" ? "approved" : decision === "reject" ? "rejected" : "cancelled";
          const stored = await trx
            .updateTable("governance_request")
            .set({
              status,
              decided_by: String(admin.personId),
              decided_at: clock.now(),
              decision_note: body.note ?? null,
              updated_at: clock.now(),
            })
            .where("id", "=", request.id)
            .returningAll()
            .executeTakeFirstOrThrow();
          const receipt = await audit({
            action:
              decision === "approve"
                ? AUDIT_ACTION.GOVERNANCE_APPROVED
                : decision === "reject"
                  ? AUDIT_ACTION.GOVERNANCE_REJECTED
                  : AUDIT_ACTION.GOVERNANCE_CANCELLED,
            objectType: AUDIT_OBJECT_TYPE.GOVERNANCE_REQUEST,
            objectId: Number(request.id),
            details: {
              kind: request.kind,
              scope: request.summary,
              initiatedBy: Number(request.initiated_by),
              decidedBy: admin.personId,
              ...(request.entitlement_id !== null
                ? { entitlementId: Number(request.entitlement_id) }
                : {}),
              ...(request.system_id !== null ? { systemId: Number(request.system_id) } : {}),
              ...(request.previous_mode !== null ? { before: request.previous_mode } : {}),
              ...(request.target_mode !== null ? { after: request.target_mode } : {}),
              ...(body.note !== undefined ? { comment: body.note } : {}),
            },
          });
          const initiator = await trx
            .selectFrom("person")
            .select("full_name")
            .where("id", "=", stored.initiated_by)
            .executeTakeFirstOrThrow();
          return { result: toDto(stored, initiator.full_name), audits: [receipt, ...receipts] };
        },
      );
    } catch (error) {
      if (error instanceof RetryImportWithPeopleError) {
        if (attempt === 10)
          throw new AppError("conflict", "Member import exceeded lock retry limit");
        for (const id of error.personIds) forceLockPersonIds.add(id);
        continue;
      }
      let cause: unknown = error;
      let deadlock = false;
      while (cause && typeof cause === "object") {
        if ("code" in cause && cause.code === "40P01") {
          deadlock = true;
          break;
        }
        cause = "cause" in cause ? cause.cause : null;
      }
      if (!deadlock || attempt === 10) throw error;
      await new Promise((resolve) => setTimeout(resolve, 15 * attempt));
    }
  }
  throw new AppError("conflict", "Member import exceeded lock retry limit");
}
