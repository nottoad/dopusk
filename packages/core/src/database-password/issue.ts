import { redactSecrets, type SystemConfig } from "@dopusk/config";
import {
  type ConnectorAccount,
  ConnectorError,
  sealForRecipient,
  validateRecipientPublicKey,
} from "@dopusk/connector-kit";
import { postgresConnectionSchema } from "@dopusk/connector-postgres/schema";
import type { DB, DopuskDatabase } from "@dopusk/db";
import type { Kysely, Transaction } from "kysely";
import {
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
  type AuditLogger,
  audit,
  discardTransactionAuditLogs,
  flushTransactionAuditLogs,
} from "../audit";
import { findSystemConnection } from "../connector-schemas";
import { resolveNotificationMailboxes } from "../notification-mailboxes";
import { type OutboxHandlerContext, type OutboxTaskFor, TaskError } from "../outbox";

type IssueFailure =
  | "grant_not_active"
  | "yandex_mdb_auth_method_mismatch"
  | "mail_not_configured"
  | "email_missing";
type PasswordTask = OutboxTaskFor<"issue_database_password">;

export interface IssueDatabasePasswordOptions {
  readonly systems: readonly SystemConfig[];
  readonly emailEnabled: boolean;
  readonly secretValues?: readonly string[];
  readonly logger?: AuditLogger;
  readonly write: (input: {
    systemCode: string;
    account: ConnectorAccount;
    beforeWrite: () => Promise<IssueFailure | undefined>;
    onPasswordGenerated: (password: string) => void;
    secretValues: readonly string[];
  }) => Promise<{ password: string; writeKey: string } | { refused: IssueFailure }>;
  readonly notifyIssued: (
    trx: Transaction<DB>,
    input: {
      credentialId: string;
      grantId: string;
      personId: string;
      systemName: string;
      username: string;
      occurredAt: Date;
    },
  ) => Promise<number>;
}

async function readOrder(db: Kysely<DB> | Transaction<DB>, task: PasswordTask) {
  return db
    .selectFrom("database_password_order as orders")
    .innerJoin("access_grant as grant", "grant.id", "orders.grant_id")
    .innerJoin("person", "person.id", "orders.person_id")
    .innerJoin("external_account as account", "account.id", "orders.external_account_id")
    .innerJoin("entitlement", "entitlement.id", "grant.entitlement_id")
    .innerJoin("target_system as system", "system.id", "entitlement.system_id")
    .innerJoin("yandex_mdb_password_state as state", "state.external_account_id", "account.id")
    .innerJoin("outbox_task as task", "task.id", "orders.task_id")
    .select([
      "orders.id",
      "orders.person_id",
      "orders.grant_id",
      "orders.external_account_id",
      "orders.access_period",
      "orders.closed_at",
      "orders.delivered_at",
      "orders.issued_at",
      "orders.reason",
      "grant.person_id as grant_person_id",
      "grant.status as grant_status",
      "grant.valid_from",
      "grant.expires_at",
      "person.status as person_status",
      "person.merged_into",
      "account.person_id as account_person_id",
      "account.system_id as account_system_id",
      "account.external_id",
      "account.login",
      "system.id as system_id",
      "system.code as system_code",
      "system.name as system_name",
      "system.connector_type",
      "state.access_period as current_period",
      "state.role_oid",
      "state.write_key",
      "state.write_outcome",
      "task.status as task_status",
      "task.requested_by",
    ])
    .where("orders.task_id", "=", task.id)
    .where("orders.grant_id", "=", task.grantId)
    .executeTakeFirst();
}

type OrderRow = NonNullable<Awaited<ReturnType<typeof readOrder>>>;

async function failureOf(
  db: Kysely<DB> | Transaction<DB>,
  row: OrderRow | undefined,
  now: Date,
  options: IssueDatabasePasswordOptions,
): Promise<IssueFailure | undefined> {
  if (!row) return "grant_not_active";
  const parsed = postgresConnectionSchema.safeParse(
    findSystemConnection(options.systems, row.system_code, row.connector_type),
  );
  if (
    row.connector_type !== "postgres" ||
    !parsed.success ||
    parsed.data.auth?.provider !== "yandex_mdb" ||
    parsed.data.auth.method !== "password"
  ) {
    return "yandex_mdb_auth_method_mismatch";
  }
  if (
    row.closed_at !== null ||
    row.delivered_at !== null ||
    row.issued_at !== null ||
    row.task_status !== "queued" ||
    row.grant_status !== "active" ||
    row.valid_from > now ||
    (row.expires_at !== null && row.expires_at <= now) ||
    row.person_status !== "active" ||
    row.merged_into !== null ||
    row.grant_person_id !== row.person_id ||
    row.account_person_id !== row.person_id ||
    row.account_system_id !== row.system_id ||
    row.current_period !== row.access_period ||
    row.role_oid === null ||
    row.requested_by !== row.person_id
  ) {
    return "grant_not_active";
  }
  if (!options.emailEnabled) return "mail_not_configured";
  if ((await resolveNotificationMailboxes(db, [row.person_id])).size !== 1) return "email_missing";
  return undefined;
}

function refused(reason: IssueFailure): TaskError {
  return new TaskError("permanent", "Database password order is no longer available", {
    code: reason,
  });
}

async function closeOrder(db: DopuskDatabase, task: PasswordTask, now: Date): Promise<void> {
  await db
    .updateTable("database_password_order")
    .set({ closed_at: now })
    .where("task_id", "=", task.id)
    .where("closed_at", "is", null)
    .where("delivered_at", "is", null)
    .execute();
}

export async function issueDatabasePassword(
  task: PasswordTask,
  ctx: OutboxHandlerContext,
  options: IssueDatabasePasswordOptions,
): Promise<{ credentialId: number }> {
  if (!task.payload)
    throw new TaskError("permanent", "Missing password recipient key", { code: "system_denied" });
  const recipientKey = Buffer.from(task.payload.recipientKey, "base64url");
  try {
    await validateRecipientPublicKey(recipientKey);
  } catch {
    throw new TaskError("permanent", "Invalid password recipient key", { code: "system_denied" });
  }

  ctx.signal.throwIfAborted();
  const initial = await readOrder(ctx.db, task);
  const initialFailure = await failureOf(ctx.db, initial, ctx.clock.now(), options);
  if (initialFailure || !initial) {
    await closeOrder(ctx.db, task, ctx.clock.now());
    throw refused(initialFailure ?? "grant_not_active");
  }
  const secretValues = [...(options.secretValues ?? [])];
  let transaction: Transaction<DB> | undefined;
  try {
    const written = await options.write({
      systemCode: initial.system_code,
      account: {
        externalId: initial.external_id,
        ...(initial.login !== null ? { login: initial.login } : {}),
      },
      beforeWrite: async () => {
        if (ctx.signal.aborted) {
          throw new ConnectorError(
            "retryable",
            "system_unavailable",
            "Password issuance was interrupted",
          );
        }
        return failureOf(ctx.db, await readOrder(ctx.db, task), ctx.clock.now(), options);
      },
      onPasswordGenerated: (password) => {
        secretValues.push(password);
      },
      secretValues,
    });
    if ("refused" in written) {
      await closeOrder(ctx.db, task, ctx.clock.now());
      throw refused(written.refused);
    }
    ctx.signal.throwIfAborted();
    const sealed = await sealForRecipient(
      written.password,
      recipientKey,
      "dopusk/database-password/v1",
      [initial.id, initial.grant_id, task.id, initial.person_id],
    );
    const result = await ctx.db.transaction().execute(async (trx) => {
      transaction = trx;
      ctx.signal.throwIfAborted();
      await trx
        .selectFrom("person")
        .select("id")
        .where("id", "=", initial.person_id)
        .forUpdate()
        .executeTakeFirst();
      await trx
        .selectFrom("external_account")
        .select("id")
        .where("id", "=", initial.external_account_id)
        .forUpdate()
        .executeTakeFirst();
      await trx
        .selectFrom("access_grant")
        .select("id")
        .where("id", "=", initial.grant_id)
        .forUpdate()
        .executeTakeFirst();
      await trx
        .selectFrom("database_password_order")
        .select("id")
        .where("id", "=", initial.id)
        .forUpdate()
        .executeTakeFirst();
      await trx
        .selectFrom("yandex_mdb_password_state")
        .select("external_account_id")
        .where("external_account_id", "=", initial.external_account_id)
        .forUpdate()
        .executeTakeFirst();
      const current = await readOrder(trx, task);
      const failure = await failureOf(trx, current, ctx.clock.now(), options);
      if (failure || !current) {
        await trx
          .updateTable("database_password_order")
          .set({ closed_at: ctx.clock.now() })
          .where("id", "=", initial.id)
          .where("closed_at", "is", null)
          .where("delivered_at", "is", null)
          .execute();
        return { failure: failure ?? "grant_not_active" } as const;
      }
      if (current.write_key !== written.writeKey || current.write_outcome !== "succeeded") {
        throw new TaskError("retryable", "The password write was superseded", {
          code: "system_unavailable",
        });
      }
      const now = ctx.clock.now();
      const emails = await options.notifyIssued(trx, {
        credentialId: current.id,
        grantId: current.grant_id,
        personId: current.person_id,
        systemName: current.system_name,
        username: current.external_id,
        occurredAt: now,
      });
      if (emails !== 1)
        throw refused(options.emailEnabled ? "email_missing" : "mail_not_configured");
      await trx
        .insertInto("database_password_pickup")
        .values({
          order_id: current.id,
          owner_person_id: current.person_id,
          sealed: Buffer.from(sealed),
          expires_at: new Date(now.getTime() + 5 * 60_000),
        })
        .execute();
      await trx
        .updateTable("database_password_order")
        .set({ issued_at: now, write_key: written.writeKey })
        .where("id", "=", current.id)
        .execute();
      const previous = await trx
        .selectFrom("database_password_order")
        .select("id")
        .where("external_account_id", "=", current.external_account_id)
        .where("id", "!=", current.id)
        .where("issued_at", "is not", null)
        .orderBy("id", "desc")
        .executeTakeFirst();
      await audit(
        trx,
        { kind: "system", login: "worker" },
        {
          action: AUDIT_ACTION.DATABASE_PASSWORD_ISSUED,
          objectType: AUDIT_OBJECT_TYPE.ACCESS_GRANT,
          objectId: Number(current.grant_id),
          details: {
            credentialId: Number(current.id),
            accountId: Number(current.external_account_id),
            systemCode: current.system_code,
            externalId: current.external_id,
            personId: Number(current.person_id),
            grantId: Number(current.grant_id),
            taskId: Number(task.id),
            requestedBy: Number(current.person_id),
            reason: current.reason === "password_first" ? "password_first" : "password_reissue",
            supersedes: previous ? Number(previous.id) : null,
          },
        },
        { clock: ctx.clock, secretValues },
      );
      ctx.signal.throwIfAborted();
      const result = { credentialId: Number(current.id) };
      const finished = await trx
        .updateTable("outbox_task")
        .set({ status: "done", result, finished_at: now, last_error: null })
        .where("id", "=", task.id)
        .where("status", "=", "queued")
        .where("attempts", "=", task.attempts)
        .returning("id")
        .executeTakeFirst();
      if (!finished)
        throw new TaskError("retryable", "Password task attempt changed", {
          code: "system_unavailable",
        });
      return { result } as const;
    });
    if (transaction) flushTransactionAuditLogs(transaction, options.logger);
    if ("failure" in result && result.failure) throw refused(result.failure);
    return result.result;
  } catch (error) {
    if (transaction) discardTransactionAuditLogs(transaction);
    if (error instanceof TaskError) {
      if (error.code === "email_missing" || error.code === "mail_not_configured") {
        await closeOrder(ctx.db, task, ctx.clock.now());
      }
      throw new TaskError(error.kind, redactSecrets(error.message, secretValues), {
        code: error.code,
      });
    }
    throw new TaskError("retryable", "Database password issuance failed");
  }
}
