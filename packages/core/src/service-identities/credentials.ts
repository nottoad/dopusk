import { redactSecrets, systemClock } from "@dopusk/config";
import {
  type ConnectorAccount,
  type ConnectorSchemaMap,
  type ExternalRef,
  type RotatedCredentialResult,
  sealServiceCredential,
  validateRecipientPublicKey,
} from "@dopusk/connector-kit";
import {
  externalRefSchema,
  type GrantServiceCredentialsResponse,
  type IssueServiceCredentialBody,
  issueServiceCredentialBodySchema,
  type ServiceCredential,
  type ServiceCredentialPickupResponse,
  type TaskAccepted,
} from "@dopusk/contract";
import type { DB, DopuskDatabase } from "@dopusk/db";
import type { Transaction } from "kysely";
import type { Actor } from "../actor";
import {
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
  type AuditLogger,
  audit,
  auditedTransaction,
  discardTransactionAuditLogs,
  flushTransactionAuditLogs,
} from "../audit";
import type { Clock } from "../clock";
import { AppError } from "../errors";
import {
  type OutboxHandlerContext,
  type OutboxService,
  type OutboxTaskFor,
  TaskError,
} from "../outbox";
import { requireUser, toPersonSummary } from "../requests/common";

const MAX_PG_BIGINT = 9_223_372_036_854_775_807n;

export const CREDENTIAL_PICKUP_TTL_MS = 5 * 60_000;

export interface RequestServiceCredentialOptions {
  outbox: OutboxService;
  connectorSchemas: ConnectorSchemaMap;
  clock?: Clock;
}

export interface PickupServiceCredentialOptions {
  clock?: Clock;
  correlationId?: string;
  logger?: AuditLogger;
  secretValues?: readonly string[];
}

export interface IssueServiceCredentialOptions {
  logger?: AuditLogger;
  secretValues?: readonly string[];
  rotate: (input: {
    systemCode: string;
    ref: ExternalRef;
    account: ConnectorAccount;
    expiresAt?: Date;
  }) => Promise<RotatedCredentialResult>;
}

function normalizePositiveId(id: number, path: string, label: string): string {
  if (!Number.isSafeInteger(id) || id <= 0 || BigInt(id) > MAX_PG_BIGINT) {
    throw new AppError("validation", `Invalid ${label}`, {
      issues: [{ path, message: "Expected a positive integer" }],
    });
  }
  return String(id);
}

function grantIsActive(grant: { status: string; expires_at: Date | null }, now: Date): boolean {
  return grant.status === "active" && (grant.expires_at === null || grant.expires_at > now);
}

function secretSafeFailure(
  error: unknown,
  fallbackMessage: string,
  secretValues: readonly string[],
): TaskError {
  if (error instanceof TaskError) {
    const code = error.code === undefined ? undefined : redactSecrets(error.code, secretValues);
    return new TaskError(error.kind, redactSecrets(error.message, secretValues), { code });
  }
  return new TaskError("retryable", fallbackMessage);
}

async function lockGrantAndHolder(trx: Transaction<DB>, grantId: string) {
  // Lock person before access_grant, matching offboarding and VPN lock ordering.
  const personRow = await trx
    .selectFrom("person")
    .innerJoin("access_grant", "access_grant.person_id", "person.id")
    .select(["person.id", "person.kind", "person.owner_id", "person.status", "person.merged_into"])
    .where("access_grant.id", "=", grantId)
    .forUpdate("person")
    .executeTakeFirst();
  if (!personRow) {
    return undefined;
  }

  const grantRow = await trx
    .selectFrom("access_grant")
    .innerJoin("entitlement", "entitlement.id", "access_grant.entitlement_id")
    .innerJoin("target_system", "target_system.id", "entitlement.system_id")
    .select([
      "access_grant.id",
      "access_grant.person_id",
      "access_grant.status",
      "access_grant.expires_at",
      "entitlement.external_ref",
      "target_system.id as systemId",
      "target_system.code as systemCode",
      "target_system.connector_type",
    ])
    .where("access_grant.id", "=", grantId)
    .forUpdate("access_grant")
    .executeTakeFirst();
  if (!grantRow) {
    return undefined;
  }

  return { holder: personRow, grant: grantRow };
}

export async function requestServiceCredential(
  db: DopuskDatabase,
  actor: Actor | null,
  grantId: number,
  body: IssueServiceCredentialBody,
  options: RequestServiceCredentialOptions,
): Promise<TaskAccepted> {
  const user = requireUser(actor);
  const id = normalizePositiveId(grantId, "id", "grant ID");
  const parsed = issueServiceCredentialBodySchema.safeParse(body);
  if (!parsed.success) {
    throw new AppError("validation", "Invalid service credential request", {
      issues: parsed.error.issues.map((issue) => ({
        path: issue.path.join("."),
        message: issue.message,
      })),
    });
  }

  const clock = options.clock ?? systemClock;
  const callerPersonId = String(user.personId);

  return db.transaction().execute(async (trx) => {
    const notFound = () => new AppError("not_found", "Service credential grant not found");
    // Refuse a caller who is not the owner before any row lock, so a stranger cannot make this
    // transaction wait on (or hold up) the holder and grant rows; the owner is checked again below
    // under the locks, because ownership may change in between.
    const preview = await trx
      .selectFrom("access_grant")
      .innerJoin("person", "person.id", "access_grant.person_id")
      .select(["person.kind", "person.owner_id"])
      .where("access_grant.id", "=", id)
      .executeTakeFirst();
    if (preview?.kind !== "service" || preview.owner_id !== callerPersonId) {
      throw notFound();
    }

    const locked = await lockGrantAndHolder(trx, id);
    if (!locked) {
      throw notFound();
    }

    const { holder, grant } = locked;
    // Only the current owner of the service identity may order token rotation; admins, the
    // service identity itself, and other callers receive 404 so existence stays hidden.
    if (holder.kind !== "service" || holder.owner_id !== callerPersonId) {
      throw notFound();
    }

    const schema =
      options.connectorSchemas[grant.systemCode] ?? options.connectorSchemas[grant.connector_type];
    if (!schema?.capabilities.includes("credentials")) {
      throw notFound();
    }

    if (holder.merged_into !== null) {
      throw new AppError("conflict", "Service identity is merged", { reason: "person_merged" });
    }
    if (holder.status === "disabled") {
      throw new AppError("conflict", "Service identity is disabled", { reason: "person_disabled" });
    }
    const now = clock.now();
    if (!grantIsActive(grant, now)) {
      throw new AppError("conflict", "Grant is not active", { reason: "grant_not_active" });
    }

    const activeCredential = await trx
      .selectFrom("service_credential")
      .select("id")
      .where("grant_id", "=", grant.id)
      .where("revoked_at", "is", null)
      .forUpdate()
      .executeTakeFirst();
    if (!activeCredential) {
      throw new AppError("conflict", "No active service credential exists for this grant", {
        reason: "credential_inactive",
      });
    }

    const task = await options.outbox.enqueue(trx, {
      operation: "issue_credential",
      grantId: grant.id,
      payload: parsed.data,
      requestedBy: user.personId,
      idempotencyKey: `issue_credential:${grant.id}:${crypto.randomUUID()}`,
    });

    return { taskId: Number(task.id) };
  });
}

export async function listGrantServiceCredentials(
  db: DopuskDatabase,
  actor: Actor | null,
  grantId: number,
): Promise<GrantServiceCredentialsResponse> {
  const user = requireUser(actor);
  const id = normalizePositiveId(grantId, "id", "grant ID");
  const notFound = () => new AppError("not_found", "Service credential grant not found");

  const grant = await db
    .selectFrom("access_grant")
    .innerJoin("person", "person.id", "access_grant.person_id")
    .select(["access_grant.id", "person.kind", "person.owner_id"])
    .where("access_grant.id", "=", id)
    .executeTakeFirst();
  if (!grant || grant.kind !== "service") {
    throw notFound();
  }

  const isAdmin = user.role === "admin";
  const isOwner = grant.owner_id === String(user.personId);
  if (!isAdmin && !isOwner) {
    throw notFound();
  }

  const rows = await db
    .selectFrom("service_credential")
    .leftJoin("person as issuer", "issuer.id", "service_credential.issued_by")
    .select([
      "service_credential.id",
      "service_credential.grant_id",
      "service_credential.external_id",
      "service_credential.issued_at",
      "service_credential.expires_at",
      "service_credential.delivered_at",
      "service_credential.revoked_at",
      "issuer.id as issuer_id",
      "issuer.login as issuer_login",
      "issuer.full_name as issuer_full_name",
      "issuer.kind as issuer_kind",
      "issuer.status as issuer_status",
      "issuer.title as issuer_title",
      "issuer.team as issuer_team",
    ])
    .where("service_credential.grant_id", "=", grant.id)
    .orderBy("service_credential.id", "desc")
    .execute();

  const items: ServiceCredential[] = rows.map((row) => ({
    id: Number(row.id),
    grantId: Number(row.grant_id),
    externalId: row.external_id,
    issuedAt: row.issued_at.toISOString(),
    expiresAt: row.expires_at.toISOString(),
    ...(row.delivered_at !== null ? { deliveredAt: row.delivered_at.toISOString() } : {}),
    ...(row.revoked_at !== null ? { revokedAt: row.revoked_at.toISOString() } : {}),
    ...(row.issuer_id !== null &&
    row.issuer_login !== null &&
    row.issuer_full_name !== null &&
    row.issuer_kind !== null &&
    row.issuer_status !== null
      ? {
          issuedBy: toPersonSummary({
            id: row.issuer_id,
            login: row.issuer_login,
            full_name: row.issuer_full_name,
            kind: row.issuer_kind,
            status: row.issuer_status,
            title: row.issuer_title,
            team: row.issuer_team,
          }),
        }
      : {}),
  }));

  return { items };
}

export async function pickupServiceCredential(
  db: DopuskDatabase,
  actor: Actor | null,
  credentialId: number,
  options: PickupServiceCredentialOptions = {},
): Promise<ServiceCredentialPickupResponse> {
  const user = requireUser(actor);
  const ownerPersonId = String(user.personId);
  const id = normalizePositiveId(credentialId, "id", "service credential ID");

  return auditedTransaction(db, { ...options, actor: user }, async ({ trx, audit, clock }) => {
    const notFound = () => new AppError("not_found", "Service credential not available");

    const credential = await trx
      .selectFrom("service_credential")
      .select("grant_id")
      .where("id", "=", id)
      .where("revoked_at", "is", null)
      .where("delivered_at", "is", null)
      .executeTakeFirst();
    if (!credential) {
      throw notFound();
    }

    const locked = await lockGrantAndHolder(trx, credential.grant_id);
    if (!locked) {
      throw notFound();
    }
    const { holder, grant } = locked;
    const now = clock.now();
    if (
      holder.kind !== "service" ||
      holder.owner_id !== ownerPersonId ||
      holder.status !== "active" ||
      holder.merged_into !== null ||
      !grantIsActive(grant, now)
    ) {
      throw notFound();
    }

    const pickup = await trx
      .deleteFrom("credential_pickup")
      .where("credential_id", "=", id)
      .where("owner_person_id", "=", ownerPersonId)
      .where("expires_at", ">", now)
      .returning("sealed")
      .executeTakeFirst();
    if (!pickup) {
      throw notFound();
    }

    const delivered = await trx
      .updateTable("service_credential")
      .set({ delivered_at: now })
      .where("id", "=", id)
      .where("revoked_at", "is", null)
      .where("delivered_at", "is", null)
      .returning("id")
      .executeTakeFirst();
    if (!delivered) {
      throw notFound();
    }

    const receipt = await audit({
      action: AUDIT_ACTION.SERVICE_CREDENTIAL_DELIVERED,
      objectType: AUDIT_OBJECT_TYPE.SERVICE_CREDENTIAL,
      objectId: Number(id),
      details: {
        credentialId: Number(id),
        grantId: Number(grant.id),
      },
    });

    return {
      result: { sealed: pickup.sealed.toString("base64url") },
      audit: receipt,
    };
  });
}

export async function issueServiceCredential(
  task: OutboxTaskFor<"issue_credential">,
  ctx: OutboxHandlerContext,
  options: IssueServiceCredentialOptions,
): Promise<{ credentialId: number }> {
  if (!task.payload || task.requestedBy === null) {
    throw new TaskError("permanent", "Service credential task payload or requester is missing", {
      code: "system_denied",
    });
  }

  const recipientKeyBytes = Buffer.from(task.payload.recipientKey, "base64url");
  try {
    await validateRecipientPublicKey(recipientKeyBytes);
  } catch {
    throw new TaskError("permanent", "Invalid service credential recipient key", {
      code: "system_denied",
    });
  }

  ctx.signal.throwIfAborted();
  const checkNow = ctx.clock.now();
  const precheck = await ctx.db
    .selectFrom("access_grant")
    .innerJoin("person", "person.id", "access_grant.person_id")
    .innerJoin("entitlement", "entitlement.id", "access_grant.entitlement_id")
    .innerJoin("target_system", "target_system.id", "entitlement.system_id")
    .leftJoin("service_credential", (join) =>
      join
        .onRef("service_credential.grant_id", "=", "access_grant.id")
        .on("service_credential.revoked_at", "is", null),
    )
    .leftJoin("external_account", "external_account.id", "service_credential.external_account_id")
    .select([
      "access_grant.id as grantId",
      "access_grant.status as grantStatus",
      "access_grant.expires_at as grantExpiresAt",
      "person.kind as holderKind",
      "person.owner_id as ownerId",
      "person.status as holderStatus",
      "person.merged_into as holderMergedInto",
      "entitlement.external_ref as externalRef",
      "target_system.code as systemCode",
      "service_credential.id as credentialId",
      "external_account.external_id as accountExternalId",
      "external_account.login as accountLogin",
    ])
    .where("access_grant.id", "=", task.grantId)
    .executeTakeFirst();

  if (!precheck) {
    throw new TaskError("permanent", "Grant not found for service credential issuance", {
      code: "credential_inactive",
    });
  }
  if (precheck.holderKind !== "service" || precheck.ownerId !== task.requestedBy) {
    throw new TaskError("permanent", "Service identity owner changed before credential issuance", {
      code: "owner_changed",
    });
  }
  if (
    precheck.holderStatus !== "active" ||
    precheck.holderMergedInto !== null ||
    !grantIsActive({ status: precheck.grantStatus, expires_at: precheck.grantExpiresAt }, checkNow)
  ) {
    throw new TaskError("permanent", "Grant or service identity is no longer active", {
      code: "credential_inactive",
    });
  }
  if (precheck.credentialId === null || precheck.accountExternalId === null) {
    throw new TaskError("permanent", "No active service credential for grant", {
      code: "credential_inactive",
    });
  }

  const parsedRef = externalRefSchema.safeParse(precheck.externalRef);
  if (!parsedRef.success) {
    throw new TaskError("permanent", "Invalid entitlement external_ref for service credential", {
      code: "credential_inactive",
    });
  }

  ctx.signal.throwIfAborted();
  const rotated = await options.rotate({
    systemCode: precheck.systemCode,
    ref: parsedRef.data,
    account: {
      externalId: precheck.accountExternalId,
      ...(precheck.accountLogin !== null ? { login: precheck.accountLogin } : {}),
    },
    ...(precheck.grantExpiresAt !== null ? { expiresAt: precheck.grantExpiresAt } : {}),
  });

  const secretValues = [...(options.secretValues ?? []), rotated.secret];
  const requestedBy = task.requestedBy;
  let transaction: Transaction<DB> | undefined;

  try {
    const result = await ctx.db.transaction().execute(async (trx) => {
      transaction = trx;
      ctx.signal.throwIfAborted();

      const locked = await lockGrantAndHolder(trx, task.grantId);
      if (!locked) {
        throw new TaskError("permanent", "Grant not found for service credential issuance", {
          code: "credential_inactive",
        });
      }
      const { holder, grant } = locked;
      const commitNow = ctx.clock.now();

      if (holder.kind !== "service" || holder.owner_id !== requestedBy) {
        throw new TaskError(
          "permanent",
          "Service identity owner changed before credential issuance",
          { code: "owner_changed" },
        );
      }
      if (
        holder.status !== "active" ||
        holder.merged_into !== null ||
        !grantIsActive(grant, commitNow)
      ) {
        throw new TaskError("permanent", "Grant or service identity is no longer active", {
          code: "credential_inactive",
        });
      }

      const current = await trx
        .selectFrom("service_credential")
        .select(["id", "external_account_id"])
        .where("grant_id", "=", grant.id)
        .where("revoked_at", "is", null)
        .forUpdate()
        .executeTakeFirst();
      if (!current) {
        throw new TaskError("permanent", "No active service credential for grant", {
          code: "credential_inactive",
        });
      }

      await trx.deleteFrom("credential_pickup").where("credential_id", "=", current.id).execute();
      await trx
        .updateTable("service_credential")
        .set({ revoked_at: commitNow })
        .where("id", "=", current.id)
        .where("revoked_at", "is", null)
        .execute();

      const inserted = await trx
        .insertInto("service_credential")
        .values({
          grant_id: grant.id,
          external_account_id: current.external_account_id,
          external_id: rotated.credentialId,
          issued_at: commitNow,
          expires_at: rotated.expiresAt,
          delivered_at: null,
          revoked_at: null,
          issued_by: requestedBy,
        })
        .returning("id")
        .executeTakeFirstOrThrow();

      const sealed = await sealServiceCredential(rotated.secret, recipientKeyBytes, {
        credentialId: inserted.id,
        grantId: grant.id,
        taskId: task.id,
        ownerPersonId: requestedBy,
      });

      await trx
        .insertInto("credential_pickup")
        .values({
          credential_id: inserted.id,
          owner_person_id: requestedBy,
          sealed: Buffer.from(sealed),
          expires_at: new Date(commitNow.getTime() + CREDENTIAL_PICKUP_TTL_MS),
        })
        .execute();

      await audit(
        trx,
        { kind: "system", login: "worker" },
        {
          action: AUDIT_ACTION.SERVICE_CREDENTIAL_ISSUED,
          objectType: AUDIT_OBJECT_TYPE.SERVICE_CREDENTIAL,
          objectId: Number(inserted.id),
          details: {
            credentialId: Number(inserted.id),
            grantId: Number(grant.id),
            systemCode: grant.systemCode,
            externalId: rotated.credentialId,
            expiresAt: rotated.expiresAt.toISOString(),
            rotatedFrom: Number(current.id),
            requestedBy: Number(requestedBy),
          },
        },
        { clock: ctx.clock, secretValues },
      );

      const taskResult = { credentialId: Number(inserted.id) };
      await trx
        .updateTable("outbox_task")
        .set({
          status: "done",
          result: taskResult,
          finished_at: commitNow,
          last_error: null,
        })
        .where("id", "=", task.id)
        .execute();

      return taskResult;
    });

    if (transaction) {
      flushTransactionAuditLogs(transaction, options.logger);
    }
    return result;
  } catch (error) {
    if (transaction) {
      discardTransactionAuditLogs(transaction);
    }
    throw secretSafeFailure(error, "Service credential issuance failed", secretValues);
  }
}

export async function cleanUpCredentialPickups(
  db: DopuskDatabase,
  { clock }: { clock: Clock },
): Promise<number> {
  const deleted = await db
    .deleteFrom("credential_pickup")
    .where("expires_at", "<=", clock.now())
    .returning("credential_id")
    .execute();
  return deleted.length;
}
