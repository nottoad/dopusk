import { systemClock } from "@dopusk/config";
import { type AuditEvent, auditActionSchema, auditObjectTypeSchema } from "@dopusk/contract";
import type { DB, DopuskDatabase } from "@dopusk/db";
import { getAppLogger, getMeter, runWithLogContext } from "@dopusk/observability";
import type { Transaction } from "kysely";
import type { Actor, ActorKind } from "../actor";
import { getActorForSession } from "../auth";
import type { Clock } from "../clock";
import { AppError } from "../errors";
import { supportedLocale } from "../locale";
import {
  AUDIT_ACTION,
  AUDIT_ACTION_SET,
  AUDIT_OBJECT_TYPE,
  AUDIT_OBJECT_TYPE_SET,
  type AuditAction,
  type AuditObjectType,
} from "./actions";
import { type AuditDetails, validateAuditDetails } from "./validate";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

declare const AUDIT_RECEIPT_BRAND: unique symbol;

export interface AuditLogger {
  info: (message: string, details?: unknown) => void;
}

export interface RecordAuditInput {
  action: AuditAction;
  objectType: AuditObjectType;
  objectId?: number;
  correlationId?: string;
  details?: AuditDetails;
}

export interface AuditWriteOptions {
  clock?: Clock;
  correlationId?: string;
  secretValues?: readonly string[];
}

export interface AuditReceipt {
  readonly [AUDIT_RECEIPT_BRAND]: true;
  readonly event: AuditEvent;
}

export interface AuditedTransactionOptions {
  actor: Actor;
  clock?: Clock;
  correlationId?: string;
  logger?: AuditLogger;
  secretValues?: readonly string[];
}

export interface AuditedTransactionContext {
  readonly trx: Transaction<DB>;
  readonly actor: Actor;
  readonly clock: Clock;
  readonly correlationId: string;
  audit: (input: RecordAuditInput) => Promise<AuditReceipt>;
}

export type AuditedResult<T> =
  | { result: T; audit: AuditReceipt }
  | { result: T; audits: readonly [AuditReceipt, ...AuditReceipt[]] };

const pendingTransactionLogs = new WeakMap<Transaction<DB>, AuditEvent[]>();
const receiptTransactions = new WeakMap<AuditReceipt, Transaction<DB>>();

function normalizeUuid(value: string | undefined, path: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  if (!UUID_RE.test(trimmed)) {
    throw new AppError("validation", "Expected a valid UUID correlationId", {
      issues: [{ path, message: "Expected a valid UUID" }],
    });
  }
  return trimmed.toLowerCase();
}

function validateObjectId(objectId: number | undefined): string | null {
  if (objectId === undefined) {
    return null;
  }
  if (!Number.isSafeInteger(objectId) || objectId <= 0) {
    throw new AppError("validation", "Invalid audit objectId", {
      issues: [{ path: "objectId", message: "Expected a positive integer" }],
    });
  }
  return String(objectId);
}

function resolveActorFields(actor: Actor): {
  actorKind: ActorKind;
  actorId: string | null;
  actorLogin: string;
} {
  const login = actor.login.trim();
  if (login.length === 0) {
    throw new AppError("validation", "Audit actor login must not be empty", {
      issues: [{ path: "actor.login", message: "Actor login is required" }],
    });
  }
  if (actor.kind === "user") {
    if (!Number.isSafeInteger(actor.personId) || actor.personId <= 0) {
      throw new AppError("validation", "Audit user actor must have a positive personId", {
        issues: [{ path: "actor.personId", message: "Expected a positive integer" }],
      });
    }
    return {
      actorKind: "user",
      actorId: String(actor.personId),
      actorLogin: login,
    };
  }
  if (actor.kind === "agent") {
    return {
      actorKind: "agent",
      actorId: actor.personId !== undefined ? String(actor.personId) : null,
      actorLogin: login,
    };
  }
  return {
    actorKind: "system",
    actorId: null,
    actorLogin: login,
  };
}

function emitAuditLogEntry(event: AuditEvent, logger?: AuditLogger): void {
  const targetLogger = logger ?? getAppLogger("audit");
  const contextActor = {
    kind: event.actorKind,
    ...(event.actorId !== undefined ? { id: event.actorId } : {}),
    login: event.actorLogin,
  };
  const logFields = {
    audit_id: event.id,
    occurred_at: event.occurredAt,
    action: event.action,
    object_type: event.objectType,
    ...(event.objectId !== undefined ? { object_id: event.objectId } : {}),
    details: event.details,
  };

  runWithLogContext(
    {
      ...(event.correlationId !== undefined ? { correlation_id: event.correlationId } : {}),
      actor: contextActor,
    },
    () => {
      targetLogger.info("audit.event", logFields);
    },
  );
}

function recordAuditLogEmitFailure(
  event: AuditEvent,
  error: unknown,
  customLogger?: AuditLogger,
): void {
  try {
    getMeter("dopusk.audit")
      .createCounter("audit_log_emit_errors", {
        description: "Number of audit log emission failures after transaction commit",
      })
      .add(1, { action: event.action });
  } catch {
    // Metrics failure must not affect the committed use case.
  }

  if (customLogger) {
    try {
      getAppLogger("audit").error("audit.log_emit_failed", {
        audit_id: event.id,
        action: event.action,
        error,
      });
    } catch {
      // Fallback logger failure must not affect the committed use case.
    }
  }
}

export function discardTransactionAuditLogs(trx: Transaction<DB>): void {
  pendingTransactionLogs.delete(trx);
}

export function flushTransactionAuditLogs(trx: Transaction<DB>, logger?: AuditLogger): void {
  const entries = pendingTransactionLogs.get(trx);
  if (!entries || entries.length === 0) {
    pendingTransactionLogs.delete(trx);
    return;
  }
  pendingTransactionLogs.delete(trx);
  for (const event of entries) {
    try {
      emitAuditLogEntry(event, logger);
    } catch (error) {
      recordAuditLogEmitFailure(event, error, logger);
    }
  }
}

export async function audit(
  trx: Transaction<DB>,
  actor: Actor,
  input: RecordAuditInput,
  options?: AuditWriteOptions,
): Promise<AuditReceipt> {
  if (!AUDIT_ACTION_SET.has(input.action)) {
    throw new AppError("validation", "Unknown audit action", {
      issues: [{ path: "action", message: `Unsupported audit action "${input.action}"` }],
    });
  }

  const objectType = input.objectType.trim();
  if (!AUDIT_OBJECT_TYPE_SET.has(objectType)) {
    throw new AppError("validation", "Unknown audit objectType", {
      issues: [
        { path: "objectType", message: `Unsupported audit objectType "${input.objectType}"` },
      ],
    });
  }

  const actorFields = resolveActorFields(actor);
  const objectIdStr = validateObjectId(input.objectId);
  const correlationId =
    normalizeUuid(input.correlationId, "correlationId") ??
    normalizeUuid(options?.correlationId, "correlationId") ??
    crypto.randomUUID();
  const details =
    actor.kind === "agent" ? { ...input.details, credentialId: actor.agentId } : input.details;
  const sanitizedDetails = validateAuditDetails(details, options?.secretValues);
  const occurredAt = (options?.clock ?? systemClock).now();

  const row = await trx
    .insertInto("audit_event")
    .values({
      occurred_at: occurredAt,
      actor_kind: actorFields.actorKind,
      actor_id: actorFields.actorId,
      actor_login: actorFields.actorLogin,
      action: input.action,
      object_type: objectType,
      object_id: objectIdStr,
      correlation_id: correlationId,
      details: JSON.stringify(sanitizedDetails),
    })
    .returning([
      "id",
      "occurred_at",
      "actor_kind",
      "actor_id",
      "actor_login",
      "action",
      "object_type",
      "object_id",
      "correlation_id",
      "details",
    ])
    .executeTakeFirstOrThrow();

  const event: AuditEvent = {
    id: Number(row.id),
    occurredAt:
      row.occurred_at instanceof Date
        ? row.occurred_at.toISOString()
        : new Date(row.occurred_at).toISOString(),
    actorKind: row.actor_kind as ActorKind,
    ...(row.actor_id !== null ? { actorId: Number(row.actor_id) } : {}),
    actorLogin: row.actor_login,
    action: auditActionSchema.parse(row.action),
    objectType: auditObjectTypeSchema.parse(row.object_type),
    ...(row.object_id !== null ? { objectId: Number(row.object_id) } : {}),
    ...(row.correlation_id !== null ? { correlationId: row.correlation_id } : {}),
    details:
      typeof row.details === "object" && row.details !== null && !Array.isArray(row.details)
        ? (row.details as Record<string, unknown>)
        : {},
  };

  const pending = pendingTransactionLogs.get(trx);
  if (pending) {
    pending.push(event);
  } else {
    pendingTransactionLogs.set(trx, [event]);
  }

  const receipt = { event } as AuditReceipt;
  receiptTransactions.set(receipt, trx);
  return receipt;
}

export async function auditedTransaction<T>(
  db: DopuskDatabase,
  options: AuditedTransactionOptions,
  fn: (ctx: AuditedTransactionContext) => Promise<AuditedResult<T>>,
): Promise<T> {
  const clock = options.clock ?? systemClock;
  const correlationId =
    normalizeUuid(options.correlationId, "correlationId") ?? crypto.randomUUID();
  let capturedTrx: Transaction<DB> | undefined;

  let out: AuditedResult<T>;
  try {
    out = await db.transaction().execute(async (trx) => {
      capturedTrx = trx;
      const output = await fn({
        trx,
        actor: options.actor,
        clock,
        correlationId,
        audit: (input) =>
          audit(trx, options.actor, input, {
            clock,
            correlationId,
            secretValues: options.secretValues,
          }),
      });

      const receipts = "audit" in output ? [output.audit] : output.audits;
      if (receipts.length === 0) {
        throw new AppError("internal", "Audited transaction produced no audit receipts");
      }
      for (const receipt of receipts) {
        if (receiptTransactions.get(receipt) !== trx) {
          throw new AppError("internal", "Audit receipt does not belong to current transaction");
        }
      }
      return output;
    });
  } catch (error) {
    if (capturedTrx) {
      pendingTransactionLogs.delete(capturedTrx);
    }
    throw error;
  }

  if (capturedTrx) {
    flushTransactionAuditLogs(capturedTrx, options.logger);
  }
  return out.result;
}

export interface RecordAdminSignInParams {
  userId: string;
  clock: Clock;
  correlationId?: string;
  logger?: AuditLogger;
  secretValues?: readonly string[];
  details?: AuditDetails;
}

export async function recordAdminSignInIfAdmin(
  db: DopuskDatabase,
  params: RecordAdminSignInParams,
): Promise<AuditEvent | null> {
  const actor = await getActorForSession(db, params.userId, params.clock);
  if (actor?.role !== "admin") {
    return null;
  }

  return auditedTransaction(
    db,
    {
      actor,
      clock: params.clock,
      correlationId: params.correlationId,
      logger: params.logger,
      secretValues: params.secretValues,
    },
    async ({ audit: record }) => {
      const receipt = await record({
        action: AUDIT_ACTION.ADMIN_SIGNED_IN,
        objectType: AUDIT_OBJECT_TYPE.AUTH_USER,
        details: params.details ?? { userId: actor.userId },
      });
      return { result: receipt.event, audit: receipt };
    },
  );
}

export interface RecordAuthAccountLinkedParams<T = void> {
  userId: string;
  providerId: string;
  accountId: string;
  clock: Clock;
  correlationId?: string;
  logger?: AuditLogger;
  secretValues?: readonly string[];
  details?: AuditDetails;
  beforeAudit?: (trx: Transaction<DB>) => Promise<T>;
}

export async function recordAuthAccountLinked<T = void>(
  db: DopuskDatabase,
  params: RecordAuthAccountLinkedParams<T>,
): Promise<AuditEvent> {
  const clock = params.clock ?? systemClock;
  const correlationId = normalizeUuid(params.correlationId, "correlationId") ?? crypto.randomUUID();
  let capturedTrx: Transaction<DB> | undefined;

  let event: AuditEvent;
  try {
    event = await db.transaction().execute(async (trx) => {
      capturedTrx = trx;
      if (params.beforeAudit) {
        await params.beforeAudit(trx);
      }

      const row = await trx
        .selectFrom("auth_user")
        .leftJoin("person", "person.id", "auth_user.person_id")
        .select([
          "auth_user.role as role",
          "auth_user.locale as locale",
          "auth_user.email as email",
          "person.id as person_id",
          "person.login as login",
        ])
        .where("auth_user.id", "=", params.userId)
        .executeTakeFirst();

      const personId =
        row?.person_id !== null && row?.person_id !== undefined ? Number(row.person_id) : undefined;
      const actor: Actor =
        row && personId !== undefined && row.login
          ? {
              kind: "user",
              userId: params.userId,
              personId,
              login: row.login,
              role: row.role === "admin" ? "admin" : "user",
              locale: supportedLocale(row.locale) ?? "en",
            }
          : { kind: "system", login: "system" };

      const receipt = await audit(
        trx,
        actor,
        {
          action: AUDIT_ACTION.AUTH_ACCOUNT_LINKED,
          objectType: AUDIT_OBJECT_TYPE.AUTH_USER,
          details: {
            userId: params.userId,
            ...(personId !== undefined ? { personId } : {}),
            ...(row?.email ? { userEmail: row.email } : {}),
            providerId: params.providerId,
            accountId: params.accountId,
            ...params.details,
          },
        },
        {
          clock,
          correlationId,
          secretValues: params.secretValues,
        },
      );
      return receipt.event;
    });
  } catch (error) {
    if (capturedTrx) {
      discardTransactionAuditLogs(capturedTrx);
    }
    throw error;
  }

  if (capturedTrx) {
    flushTransactionAuditLogs(capturedTrx, params.logger);
  }
  return event;
}
