import { type SystemConfig, systemClock } from "@dopusk/config";
import { postgresConnectionSchema } from "@dopusk/connector-postgres/schema";
import {
  type DatabasePasswordOrderBody,
  type DatabasePasswordRefusedReason,
  databasePasswordOrderBodySchema,
  type TaskAccepted,
} from "@dopusk/contract";
import type { DB, DopuskDatabase } from "@dopusk/db";
import type { Transaction } from "kysely";
import type { Actor } from "../actor";
import {
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
  audit,
  discardTransactionAuditLogs,
  flushTransactionAuditLogs,
} from "../audit";
import type { Clock } from "../clock";
import { findSystemConnection } from "../connector-schemas";
import { AppError } from "../errors";
import { resolveNotificationMailboxes } from "../notification-mailboxes";
import type { OutboxService } from "../outbox";
import { requireUser } from "../requests/common";
import { lockPasswordOrderRows } from "./locks";

export interface DatabasePasswordOrderOptions {
  readonly systems: readonly SystemConfig[];
  readonly outbox: OutboxService;
  readonly emailEnabled: boolean;
  readonly clock?: Clock;
  readonly correlationId?: string;
  readonly secretValues?: readonly string[];
}

export async function requestDatabasePassword(
  db: DopuskDatabase,
  actor: Actor | null,
  grantId: number,
  body: DatabasePasswordOrderBody,
  options: DatabasePasswordOrderOptions,
): Promise<TaskAccepted> {
  const user = requireUser(actor);
  if (!Number.isSafeInteger(grantId) || grantId <= 0) {
    throw new AppError("validation", "Invalid grant ID");
  }
  const parsedBody = databasePasswordOrderBodySchema.safeParse(body);
  if (!parsedBody.success) throw new AppError("validation", "Invalid database password request");
  const clock = options.clock ?? systemClock;
  const notFound = () => new AppError("not_found", "Grant not found");
  const personId = String(user.personId);
  let transaction: Transaction<DB> | undefined;
  let result: { taskId: number } | { refusal: DatabasePasswordRefusedReason };
  try {
    result = await db.transaction().execute(async (trx) => {
      transaction = trx;
      const preview = await trx
        .selectFrom("access_grant as grant")
        .innerJoin("entitlement", "entitlement.id", "grant.entitlement_id")
        .select(["grant.person_id", "entitlement.system_id"])
        .where("grant.id", "=", String(grantId))
        .executeTakeFirst();
      if (!preview || preview.person_id !== personId) throw notFound();
      const accountId = await lockPasswordOrderRows(trx, {
        personId,
        grantId: String(grantId),
        account: { systemId: preview.system_id },
        order: "open",
      });
      const person = await trx
        .selectFrom("person")
        .select(["id", "status", "merged_into"])
        .where("id", "=", personId)
        .executeTakeFirst();
      if (!person) throw notFound();
      const account =
        accountId === undefined
          ? undefined
          : await trx
              .selectFrom("external_account")
              .select(["id", "person_id"])
              .where("id", "=", accountId)
              .executeTakeFirst();
      const grant = await trx
        .selectFrom("access_grant as grant")
        .innerJoin("entitlement", "entitlement.id", "grant.entitlement_id")
        .innerJoin("target_system as system", "system.id", "entitlement.system_id")
        .select([
          "grant.person_id",
          "grant.status",
          "grant.valid_from",
          "grant.expires_at",
          "system.id as system_id",
          "system.code as system_code",
          "system.connector_type",
        ])
        .where("grant.id", "=", String(grantId))
        .executeTakeFirst();
      if (!grant || grant.person_id !== personId || grant.system_id !== preview.system_id) {
        throw notFound();
      }
      const now = clock.now();
      const refuse = async (reason: DatabasePasswordRefusedReason) => {
        await audit(
          trx,
          user,
          {
            action: AUDIT_ACTION.DATABASE_PASSWORD_REFUSED,
            objectType: AUDIT_OBJECT_TYPE.ACCESS_GRANT,
            objectId: grantId,
            details: { grantId, systemCode: grant.system_code, reason },
          },
          { clock, correlationId: options.correlationId, secretValues: options.secretValues },
        );
        return { refusal: reason };
      };
      const connection = postgresConnectionSchema.safeParse(
        findSystemConnection(options.systems, grant.system_code, grant.connector_type),
      );
      if (
        grant.connector_type !== "postgres" ||
        !connection.success ||
        connection.data.auth?.provider !== "yandex_mdb" ||
        connection.data.auth.method !== "password"
      ) {
        return refuse("yandex_mdb_auth_method_mismatch");
      }
      if (!account) return refuse("account_missing");
      const state = await trx
        .selectFrom("yandex_mdb_password_state")
        .select(["access_period", "role_oid"])
        .where("external_account_id", "=", account.id)
        .executeTakeFirst();
      if (!state?.role_oid) return refuse("yandex_mdb_user_conflict");
      if (
        person.status !== "active" ||
        person.merged_into !== null ||
        grant.status !== "active" ||
        grant.valid_from > now ||
        (grant.expires_at !== null && grant.expires_at <= now)
      ) {
        return refuse("grant_not_active");
      }
      const open = await trx
        .selectFrom("database_password_order as orders")
        .innerJoin("outbox_task as task", "task.id", "orders.task_id")
        .innerJoin("access_grant as ordering_grant", "ordering_grant.id", "orders.grant_id")
        .leftJoin("database_password_pickup as pickup", "pickup.order_id", "orders.id")
        .select([
          "orders.id",
          "orders.person_id",
          "orders.access_period",
          "orders.issued_at",
          "task.status",
          "pickup.expires_at",
          "ordering_grant.person_id as grant_person_id",
          "ordering_grant.status as grant_status",
          "ordering_grant.valid_from as grant_valid_from",
          "ordering_grant.expires_at as grant_expires_at",
        ])
        .where("orders.external_account_id", "=", account.id)
        .where("orders.delivered_at", "is", null)
        .where("orders.closed_at", "is", null)
        .executeTakeFirst();
      if (open) {
        if (
          open.status === "failed" ||
          open.person_id !== personId ||
          account.person_id !== personId ||
          open.grant_person_id !== personId ||
          open.grant_status !== "active" ||
          open.grant_valid_from > now ||
          (open.grant_expires_at !== null && open.grant_expires_at <= now) ||
          open.access_period !== state.access_period ||
          (open.issued_at !== null && (open.expires_at === null || open.expires_at <= now))
        ) {
          await trx
            .updateTable("database_password_order")
            .set({ closed_at: now })
            .where("id", "=", open.id)
            .execute();
        } else {
          return refuse("password_order_pending");
        }
      }
      const previousDelivery = await trx
        .selectFrom("database_password_order")
        .select("id")
        .where("external_account_id", "=", account.id)
        .where("access_period", "=", state.access_period)
        .where("delivered_at", "is not", null)
        .executeTakeFirst();
      if (connection.data.auth.reissue === "once" && previousDelivery) {
        return refuse("password_reissue_off");
      }
      if (!options.emailEnabled) return refuse("mail_not_configured");
      if ((await resolveNotificationMailboxes(trx, [personId])).size !== 1) {
        return refuse("email_missing");
      }
      const previousIssue = await trx
        .selectFrom("database_password_order")
        .select("id")
        .where("external_account_id", "=", account.id)
        .where("access_period", "=", state.access_period)
        .where("issued_at", "is not", null)
        .executeTakeFirst();
      const task = await options.outbox.enqueue(trx, {
        operation: "issue_database_password",
        grantId,
        payload: parsedBody.data,
        requestedBy: user.personId,
        idempotencyKey: `issue_database_password:${grantId}:${crypto.randomUUID()}`,
      });
      await trx
        .insertInto("database_password_order")
        .values({
          external_account_id: account.id,
          person_id: personId,
          grant_id: String(grantId),
          task_id: task.id,
          access_period: state.access_period,
          ordered_at: now,
          reason: previousIssue ? "password_reissue" : "password_first",
        })
        .execute();
      return { taskId: Number(task.id) };
    });
  } catch (error) {
    if (transaction) discardTransactionAuditLogs(transaction);
    throw error;
  }
  if (transaction) flushTransactionAuditLogs(transaction);
  if ("refusal" in result) {
    throw new AppError("conflict", "Database password order refused", { reason: result.refusal });
  }
  return result;
}
