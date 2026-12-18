import { type SystemConfig, systemClock } from "@dopusk/config";
import { postgresConnectionSchema } from "@dopusk/connector-postgres/schema";
import type { DatabasePasswordPickupResponse } from "@dopusk/contract";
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
import { requireUser } from "../requests/common";
import { lockPasswordOrderRows } from "./locks";

export interface DatabasePasswordPickupOptions {
  readonly systems: readonly SystemConfig[];
  readonly clock?: Clock;
  readonly correlationId?: string;
  readonly secretValues?: readonly string[];
}

export async function pickupDatabasePassword(
  db: DopuskDatabase,
  actor: Actor | null,
  credentialId: number,
  options: DatabasePasswordPickupOptions,
): Promise<DatabasePasswordPickupResponse> {
  const user = requireUser(actor);
  if (!Number.isSafeInteger(credentialId) || credentialId <= 0) {
    throw new AppError("validation", "Invalid credential ID");
  }
  const notFound = () => new AppError("not_found", "Database password not available");
  const clock = options.clock ?? systemClock;
  const personId = String(user.personId);
  let transaction: Transaction<DB> | undefined;
  let result: DatabasePasswordPickupResponse | null;
  try {
    result = await db.transaction().execute(async (trx) => {
      transaction = trx;
      const preview = await trx
        .selectFrom("database_password_order")
        .select(["person_id", "external_account_id", "grant_id"])
        .where("id", "=", String(credentialId))
        .executeTakeFirst();
      if (!preview || preview.person_id !== personId) throw notFound();
      await lockPasswordOrderRows(trx, {
        personId,
        grantId: preview.grant_id,
        account: { id: preview.external_account_id },
        order: { id: String(credentialId) },
      });
      const person = await trx
        .selectFrom("person")
        .select(["id", "status", "merged_into"])
        .where("id", "=", personId)
        .executeTakeFirst();
      const account = await trx
        .selectFrom("external_account")
        .select(["id", "person_id", "system_id", "external_id"])
        .where("id", "=", preview.external_account_id)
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
        .where("grant.id", "=", preview.grant_id)
        .executeTakeFirst();
      const order = await trx
        .selectFrom("database_password_order as orders")
        .innerJoin("outbox_task as task", "task.id", "orders.task_id")
        .select([
          "orders.id",
          "orders.person_id",
          "orders.grant_id",
          "orders.external_account_id",
          "orders.access_period",
          "orders.reason",
          "orders.issued_at",
          "orders.delivered_at",
          "orders.closed_at",
          "task.status as task_status",
        ])
        .where("orders.id", "=", String(credentialId))
        .executeTakeFirst();
      if (
        !order ||
        order.person_id !== personId ||
        order.closed_at !== null ||
        order.delivered_at !== null
      ) {
        return null;
      }
      const now = clock.now();
      const close = async () => {
        await trx
          .updateTable("database_password_order")
          .set({ closed_at: now })
          .where("id", "=", order.id)
          .where("closed_at", "is", null)
          .execute();
        return null;
      };
      if (
        !person ||
        person.status !== "active" ||
        person.merged_into !== null ||
        !account ||
        account.person_id !== personId ||
        !grant ||
        grant.person_id !== personId ||
        account.system_id !== grant.system_id ||
        grant.status !== "active" ||
        grant.valid_from > now ||
        (grant.expires_at !== null && grant.expires_at <= now) ||
        order.task_status === "failed"
      ) {
        return close();
      }
      const connection = postgresConnectionSchema.safeParse(
        findSystemConnection(options.systems, grant.system_code, grant.connector_type),
      );
      if (
        grant.connector_type !== "postgres" ||
        !connection.success ||
        connection.data.auth?.provider !== "yandex_mdb" ||
        connection.data.auth.method !== "password"
      ) {
        await trx.deleteFrom("database_password_pickup").where("order_id", "=", order.id).execute();
        return close();
      }
      const state = await trx
        .selectFrom("yandex_mdb_password_state")
        .select(["access_period", "role_oid"])
        .where("external_account_id", "=", account.id)
        .executeTakeFirst();
      if (!state?.role_oid || state.access_period !== order.access_period) return close();
      if (order.issued_at === null) return null;
      const pickup = await trx
        .deleteFrom("database_password_pickup")
        .where("order_id", "=", order.id)
        .where("owner_person_id", "=", personId)
        .where("expires_at", ">", now)
        .returning("sealed")
        .executeTakeFirst();
      if (!pickup) return close();
      await trx
        .updateTable("database_password_order")
        .set({ delivered_at: now })
        .where("id", "=", order.id)
        .execute();
      await audit(
        trx,
        user,
        {
          action: AUDIT_ACTION.DATABASE_PASSWORD_DELIVERED,
          objectType: AUDIT_OBJECT_TYPE.ACCESS_GRANT,
          objectId: Number(order.grant_id),
          details: {
            credentialId,
            grantId: Number(order.grant_id),
            systemCode: grant.system_code,
            externalId: account.external_id,
            reason: order.reason === "password_first" ? "password_first" : "password_reissue",
          },
        },
        { clock, correlationId: options.correlationId, secretValues: options.secretValues },
      );
      return { sealed: pickup.sealed.toString("base64url") };
    });
  } catch (error) {
    if (transaction) discardTransactionAuditLogs(transaction);
    throw error;
  }
  if (transaction) flushTransactionAuditLogs(transaction);
  if (!result) throw notFound();
  return result;
}
