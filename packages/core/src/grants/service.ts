import { systemClock } from "@dopusk/config";
import type { TaskAccepted } from "@dopusk/contract";
import type { DB, DopuskDatabase } from "@dopusk/db";
import type { Transaction } from "kysely";
import type { Actor } from "../actor";
import { AUDIT_ACTION, AUDIT_OBJECT_TYPE, type AuditLogger, auditedTransaction } from "../audit";
import { requireAdmin } from "../auth";
import { recalculateRequestStatuses } from "../catalog/request-status";
import type { Clock } from "../clock";
import { AppError } from "../errors";
import {
  lockPersonSystemAccess,
  lockReferencedPeople,
} from "../external-accounts/snapshot-presence";
import type { OutboxService } from "../outbox";
import { liveSourceItemIds, type RecomputeResult, releaseSources } from "./sources";

export interface GrantMutationOptions {
  clock?: Clock;
  correlationId?: string;
  logger?: AuditLogger;
  secretValues?: readonly string[];
  outbox: OutboxService;
}

const OPEN_GRANT_UNIQUE_CONSTRAINT = "access_grant_open_uq";
const MAX_PG_BIGINT = 9_223_372_036_854_775_807n;

export function normalizeGrantId(id: number): string {
  if (!Number.isSafeInteger(id) || id <= 0 || BigInt(id) > MAX_PG_BIGINT) {
    throw new AppError("validation", "Invalid grant ID", {
      issues: [{ path: "id", message: "Expected a positive integer" }],
    });
  }
  return String(id);
}

function isOpenGrantUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "23505" &&
    "constraint" in error &&
    error.constraint === OPEN_GRANT_UNIQUE_CONSTRAINT
  );
}

// The holder and the acting admin are locked before the grant row, because person locks come first
// in the lock order and the later locks and foreign key checks take them.
async function lockGrantPeople(
  trx: Transaction<DB>,
  grantId: string,
  adminPersonId: number,
): Promise<void> {
  const grant = await trx
    .selectFrom("access_grant")
    .select("person_id")
    .where("id", "=", grantId)
    .executeTakeFirst();
  if (grant) {
    await lockReferencedPeople(trx, [grant.person_id, String(adminPersonId)]);
  }
}

async function loadGrantAuditSubjects(
  trx: Transaction<DB>,
  grant: { entitlement_id: string; person_id: string; request_item_id: string | null },
) {
  const [entitlement, person, requestItem] = await Promise.all([
    trx
      .selectFrom("entitlement")
      .innerJoin("target_system", "target_system.id", "entitlement.system_id")
      .select((eb) => [
        "entitlement.id",
        "entitlement.code",
        "entitlement.name",
        eb.ref("target_system.code").as("system_code"),
        eb.ref("target_system.name").as("system_name"),
      ])
      .where("entitlement.id", "=", grant.entitlement_id)
      .executeTakeFirstOrThrow(),
    trx
      .selectFrom("person")
      .select(["id", "login", "full_name"])
      .where("id", "=", grant.person_id)
      .executeTakeFirstOrThrow(),
    grant.request_item_id === null
      ? Promise.resolve(undefined)
      : trx
          .selectFrom("request_item")
          .select(["id", "request_id"])
          .where("id", "=", grant.request_item_id)
          .executeTakeFirst(),
  ]);
  return { entitlement, person, requestItem };
}

export async function retryGrant(
  db: DopuskDatabase,
  actor: Actor | null,
  grantId: number,
  options: GrantMutationOptions,
): Promise<TaskAccepted> {
  const admin = requireAdmin(actor);
  const id = normalizeGrantId(grantId);
  const clock = options.clock ?? systemClock;
  const now = clock.now();

  return auditedTransaction(
    db,
    {
      actor: admin,
      clock,
      correlationId: options.correlationId,
      logger: options.logger,
      secretValues: options.secretValues,
    },
    async ({ trx, audit: record }) => {
      await lockGrantPeople(trx, id, admin.personId);
      const grant = await trx
        .selectFrom("access_grant")
        .selectAll()
        .where("id", "=", id)
        .forUpdate()
        .executeTakeFirst();

      if (!grant) {
        throw new AppError("not_found", "Grant not found");
      }
      if (grant.status !== "failed" && grant.status !== "revoking") {
        throw new AppError("conflict", "Only failed or revoking grants can be retried", {
          reason: "not_retryable",
        });
      }

      const previousStatus = grant.status;
      const nextStatus = grant.status === "failed" ? "pending" : "revoking";
      if (grant.status === "failed") {
        const { system_id: systemId } = await trx
          .selectFrom("entitlement")
          .select("system_id")
          .where("id", "=", grant.entitlement_id)
          .executeTakeFirstOrThrow();
        await lockPersonSystemAccess(trx, grant.person_id, systemId, {
          personIds: [String(admin.personId)],
        });
        try {
          await trx
            .updateTable("access_grant")
            .set({ status: "pending" })
            .where("id", "=", grant.id)
            .execute();
        } catch (error) {
          if (isOpenGrantUniqueViolation(error)) {
            throw new AppError("conflict", "An active grant already exists for this access", {
              reason: "open_grant_exists",
            });
          }
          throw error;
        }

        const itemIds = await liveSourceItemIds(trx, grant);
        const updatedItems =
          itemIds.length === 0
            ? []
            : await trx
                .updateTable("request_item")
                .set({ status: "approved" })
                .where("id", "in", itemIds)
                .where("status", "=", "failed")
                .returning("request_id")
                .execute();
        const requestIds = [...new Set(updatedItems.map((item) => item.request_id))];
        if (requestIds.length > 0) {
          await recalculateRequestStatuses(trx, requestIds, now);
          await trx
            .updateTable("request")
            .set({ archived_at: null })
            .where("id", "in", requestIds)
            .execute();
        }
      }

      const task = await options.outbox.enqueue(trx, {
        operation: "sync_grant",
        grantId: grant.id,
        grantStatus: nextStatus,
        expiresAt: grant.expires_at,
        requestedBy: admin.personId,
      });

      const { entitlement, person, requestItem } = await loadGrantAuditSubjects(trx, grant);
      const receipt = await record({
        action: AUDIT_ACTION.GRANT_RETRIED,
        objectType: AUDIT_OBJECT_TYPE.ACCESS_GRANT,
        objectId: Number(grant.id),
        details: {
          systemCode: entitlement.system_code,
          systemName: entitlement.system_name,
          entitlementId: Number(entitlement.id),
          entitlementCode: entitlement.code,
          entitlementName: entitlement.name,
          personId: Number(person.id),
          personLogin: person.login,
          personName: person.full_name,
          taskId: Number(task.id),
          previousStatus,
          status: nextStatus,
          ...(requestItem
            ? {
                requestId: Number(requestItem.request_id),
                requestItemId: Number(requestItem.id),
              }
            : {}),
        },
      });

      return { result: { taskId: Number(task.id) }, audit: receipt };
    },
  );
}

export async function closeGrant(
  db: DopuskDatabase,
  actor: Actor | null,
  grantId: number,
  options: GrantMutationOptions,
): Promise<TaskAccepted> {
  const admin = requireAdmin(actor);
  const id = normalizeGrantId(grantId);
  const clock = options.clock ?? systemClock;

  return auditedTransaction(
    db,
    {
      actor: admin,
      clock,
      correlationId: options.correlationId,
      logger: options.logger,
      secretValues: options.secretValues,
    },
    async ({ trx, audit: record }) => {
      await lockGrantPeople(trx, id, admin.personId);
      const grant = await trx
        .selectFrom("access_grant")
        .selectAll()
        .where("id", "=", id)
        .forUpdate()
        .executeTakeFirst();

      if (!grant) {
        throw new AppError("not_found", "Grant not found");
      }
      if (grant.status !== "failed") {
        throw new AppError("conflict", "Only failed grants can be closed", {
          reason: "not_failed",
        });
      }

      let closed: RecomputeResult;
      try {
        closed = await releaseSources(
          trx,
          { grantId: grant.id, scope: "all", cause: { reason: "manual" } },
          {
            now: clock.now(),
            clock,
            record,
            outbox: options.outbox,
            requestedBy: admin.personId,
          },
        );
      } catch (error) {
        if (isOpenGrantUniqueViolation(error)) {
          throw new AppError("conflict", "An active grant already exists for this access", {
            reason: "open_grant_exists",
          });
        }
        throw error;
      }
      const task = closed.task;
      if (!task) {
        throw new AppError("internal", "Closing the grant queued no revocation");
      }

      const { entitlement, person, requestItem } = await loadGrantAuditSubjects(trx, grant);
      const receipt = await record({
        action: AUDIT_ACTION.GRANT_CLOSED,
        objectType: AUDIT_OBJECT_TYPE.ACCESS_GRANT,
        objectId: Number(grant.id),
        details: {
          systemCode: entitlement.system_code,
          systemName: entitlement.system_name,
          entitlementId: Number(entitlement.id),
          entitlementCode: entitlement.code,
          entitlementName: entitlement.name,
          personId: Number(person.id),
          personLogin: person.login,
          personName: person.full_name,
          taskId: Number(task.id),
          previousStatus: grant.status,
          status: "revoking",
          reason: "manual",
          ...(requestItem
            ? {
                requestId: Number(requestItem.request_id),
                requestItemId: Number(requestItem.id),
              }
            : {}),
        },
      });

      return { result: { taskId: Number(task.id) }, audit: receipt };
    },
  );
}
