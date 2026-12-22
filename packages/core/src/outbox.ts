import { isSecretKeyName, redactSecrets } from "@dopusk/config";
import { ConnectorError } from "@dopusk/connector-kit";
import {
  connectorErrorReasonSchema,
  type DatabasePasswordOrderBody,
  databasePasswordOrderBodySchema,
  type IssueServiceCredentialBody,
  type IssueVpnProfilePayload,
  issueServiceCredentialBodySchema,
  issueVpnProfilePayloadSchema,
} from "@dopusk/contract";
import {
  type DB,
  type DopuskDatabase,
  type Json,
  type JsonValue,
  OUTBOX_OPERATIONS,
  type OutboxOperation,
  type OutboxTask,
} from "@dopusk/db";
import { captureActiveSpanErrorRecorder } from "@dopusk/observability";
import { type Selectable, sql, type Transaction } from "kysely";
import {
  fromKysely,
  type JobResult,
  type JobWithMetadata,
  type PgBoss,
  type ScheduleOptions,
} from "pg-boss";
import { discardTransactionAuditLogs, flushTransactionAuditLogs } from "./audit";
import type { Clock } from "./clock";
import { AppError } from "./errors";
import { lockPersonSystemAccess } from "./external-accounts/snapshot-presence";

export { OUTBOX_OPERATIONS, type OutboxOperation };

const OUTBOX_TASK_STATUSES = ["queued", "done", "failed"] as const;
type OutboxTaskStatus = (typeof OUTBOX_TASK_STATUSES)[number];

export type TaskFailureKind = "retryable" | "permanent";

export class TaskError extends Error {
  readonly kind: TaskFailureKind;
  readonly code?: string;
  readonly details?: Record<string, JsonValue>;

  constructor(
    kind: TaskFailureKind,
    message: string,
    options?: { code?: string; cause?: unknown; details?: Record<string, JsonValue> },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "TaskError";
    this.kind = kind;
    this.code = options?.code;
    this.details = options?.details;
  }
}

export class RetryOutboxRecovery extends Error {
  constructor(cause: TaskError) {
    super(cause.message, { cause });
    this.name = "RetryOutboxRecovery";
  }
}

export type DbId = string | number | bigint;

export type OutboxPayload = Record<string, JsonValue | undefined>;

type OutboxTaskSubject =
  | {
      operation: "sync_grant";
      grantId: DbId;
      grantStatus?: string;
      expiresAt?: Date | string | null;
      personId?: never;
      systemId?: never;
      entitlementId?: never;
      notificationId?: never;
      driftEventId?: never;
    }
  | {
      operation: "issue_vpn_profile";
      grantId: DbId;
      payload?: IssueVpnProfilePayload;
      personId?: never;
      systemId?: never;
      entitlementId?: never;
      notificationId?: never;
      driftEventId?: never;
    }
  | {
      operation: "issue_credential";
      grantId: DbId;
      payload: IssueServiceCredentialBody;
      idempotencyKey: string;
      personId?: never;
      systemId?: never;
      entitlementId?: never;
      notificationId?: never;
      driftEventId?: never;
    }
  | {
      operation: "issue_database_password";
      grantId: DbId;
      payload: DatabasePasswordOrderBody;
      idempotencyKey: string;
      personId?: never;
      systemId?: never;
      entitlementId?: never;
      notificationId?: never;
      driftEventId?: never;
    }
  | {
      operation: "ensure_account";
      personId: DbId;
      systemId: DbId;
      inviteOnly?: boolean;
      grantId?: never;
      entitlementId?: never;
      notificationId?: never;
      driftEventId?: never;
    }
  | {
      operation: "disable_account";
      personId: DbId;
      systemId: DbId;
      grantId?: never;
      entitlementId?: never;
      notificationId?: never;
      driftEventId?: never;
    }
  | {
      operation: "enable_account";
      personId: DbId;
      systemId: DbId;
      grantId?: never;
      entitlementId?: never;
      notificationId?: never;
      driftEventId?: never;
    }
  | {
      operation: "apply_entitlement";
      entitlementId: DbId;
      revision?: number;
      grantId?: never;
      personId?: never;
      systemId?: never;
      notificationId?: never;
      driftEventId?: never;
    }
  | {
      operation: "refresh_snapshot";
      systemId: DbId;
      grantId?: never;
      personId?: never;
      entitlementId?: never;
      notificationId?: never;
      driftEventId?: never;
    }
  | {
      operation: "check_connection";
      systemId: DbId;
      grantId?: never;
      personId?: never;
      entitlementId?: never;
      notificationId?: never;
      driftEventId?: never;
    }
  | {
      operation: "remove_account_access";
      systemId: DbId;
      externalAccountId: DbId;
      grantId?: never;
      personId?: never;
      entitlementId?: never;
      notificationId?: never;
      driftEventId?: never;
    }
  | {
      operation: "notify";
      notificationId: DbId;
      grantId?: never;
      personId?: never;
      systemId?: never;
      entitlementId?: never;
      driftEventId?: never;
    }
  | {
      operation: "resolve_drift";
      driftEventId: DbId;
      grantId?: never;
      personId?: never;
      systemId?: never;
      entitlementId?: never;
      notificationId?: never;
    }
  | {
      operation: "issue_ssh_certificate";
      personId: DbId;
      systemId: DbId;
      idempotencyKey: string;
      grantId?: never;
      entitlementId?: never;
      notificationId?: never;
      driftEventId?: never;
    };

interface OutboxRetryConfig {
  retryLimit: number;
  retryDelay: number;
  retryDelayMax: number;
}

export interface OutboxJobOptions {
  priority?: number;
  idempotencyKey?: string;
  retryLimit?: number;
  retryDelaySeconds?: number;
  retryDelayMaxSeconds?: number;
  retryBackoff?: boolean;
  expireInSeconds?: number;
  deleteAfterSeconds?: number;
  retentionSeconds?: number;
}

type OutboxKeyedSubject =
  | Exclude<OutboxTaskSubject, { operation: "sync_grant" | "apply_entitlement" }>
  | (Extract<OutboxTaskSubject, { operation: "sync_grant" }> &
      ({ grantStatus: string } | { idempotencyKey: string }))
  | (Extract<OutboxTaskSubject, { operation: "apply_entitlement" }> &
      ({ revision: number } | { idempotencyKey: string }));

export type OutboxTaskInput = OutboxKeyedSubject & {
  payload?: OutboxPayload;
  requestedBy?: DbId | null;
} & OutboxJobOptions;

interface OutboxTaskBase {
  id: string;
  operation: OutboxOperation;
  grantId: string | null;
  personId: string | null;
  systemId: string | null;
  entitlementId: string | null;
  notificationId: string | null;
  driftEventId: string | null;
  payload: Json;
  idempotencyKey: string;
  status: OutboxTaskStatus;
  attempts: number;
  lastError: string | null;
  result: Json | null;
  requestedBy: string | null;
  createdAt: Date;
  finishedAt: Date | null;
}

interface OutboxTaskByOperation {
  sync_grant: OutboxTaskBase & { operation: "sync_grant"; grantId: string };
  issue_vpn_profile: OutboxTaskBase & {
    operation: "issue_vpn_profile";
    grantId: string;
    payload: IssueVpnProfilePayload | null;
  };
  issue_credential: OutboxTaskBase & {
    operation: "issue_credential";
    grantId: string;
    payload: IssueServiceCredentialBody | null;
  };
  issue_database_password: OutboxTaskBase & {
    operation: "issue_database_password";
    grantId: string;
    payload: DatabasePasswordOrderBody | null;
  };
  ensure_account: OutboxTaskBase & {
    operation: "ensure_account";
    personId: string;
    systemId: string;
  };
  disable_account: OutboxTaskBase & {
    operation: "disable_account";
    personId: string;
    systemId: string;
  };
  enable_account: OutboxTaskBase & {
    operation: "enable_account";
    personId: string;
    systemId: string;
  };
  apply_entitlement: OutboxTaskBase & {
    operation: "apply_entitlement";
    entitlementId: string;
  };
  refresh_snapshot: OutboxTaskBase & { operation: "refresh_snapshot"; systemId: string };
  check_connection: OutboxTaskBase & { operation: "check_connection"; systemId: string };
  remove_account_access: OutboxTaskBase & { operation: "remove_account_access"; systemId: string };
  notify: OutboxTaskBase & { operation: "notify"; notificationId: string };
  resolve_drift: OutboxTaskBase & { operation: "resolve_drift"; driftEventId: string };
  issue_ssh_certificate: OutboxTaskBase & {
    operation: "issue_ssh_certificate";
    personId: string;
    systemId: string;
  };
}

export type OutboxTaskFor<Op extends OutboxOperation> = OutboxTaskByOperation[Op];
export type OutboxTaskRecord = OutboxTaskByOperation[OutboxOperation];

const DEFAULT_OUTBOX_RETRY_CONFIG: OutboxRetryConfig = {
  retryLimit: 10,
  retryDelay: 30_000,
  retryDelayMax: 600_000,
};
const DEFAULT_EXPIRE_IN_SECONDS = 900;
const DEFAULT_DELETE_AFTER_SECONDS = 604_800;
const DEFAULT_RETENTION_SECONDS = 1_209_600;
const DEFAULT_POLLING_INTERVAL_SECONDS = 1;
const DEFAULT_LOCAL_CONCURRENCY = 2;

function formatExpiresAtKey(expiresAt?: Date | string | null): string {
  if (expiresAt === null || expiresAt === undefined) {
    return "perpetual";
  }
  const date = expiresAt instanceof Date ? expiresAt : new Date(expiresAt);
  if (Number.isNaN(date.getTime())) {
    return String(expiresAt);
  }
  return date.toISOString();
}

export const outboxIdempotencyKey = {
  syncGrant: (grantId: DbId, status: string, expiresAt?: Date | string | null): string =>
    `sync_grant:${String(grantId)}:${status}:${formatExpiresAtKey(expiresAt)}`,
  issueVpnProfile: (grantId: DbId): string => `issue_vpn_profile:${String(grantId)}`,
  ensureAccount: (personId: DbId, systemId: DbId, inviteOnly = false): string =>
    inviteOnly
      ? `ensure_account:${String(personId)}:${String(systemId)}:invite`
      : `ensure_account:${String(personId)}:${String(systemId)}`,
  disableAccount: (personId: DbId, systemId: DbId, driftEventId?: DbId): string =>
    driftEventId !== undefined
      ? `disable_account:${String(personId)}:${String(systemId)}:drift:${String(driftEventId)}`
      : `disable_account:${String(personId)}:${String(systemId)}`,
  enableAccount: (personId: DbId, systemId: DbId, driftEventId?: DbId): string =>
    driftEventId !== undefined
      ? `enable_account:${String(personId)}:${String(systemId)}:drift:${String(driftEventId)}`
      : `enable_account:${String(personId)}:${String(systemId)}`,
  applyEntitlement: (entitlementId: DbId, revision: number): string =>
    `apply_entitlement:${String(entitlementId)}:${revision}`,
  refreshSnapshot: (systemId: DbId): string => `refresh_snapshot:${String(systemId)}`,
  checkConnection: (systemId: DbId): string => `check_connection:${String(systemId)}`,
  removeAccountAccess: (systemId: DbId, externalAccountId: DbId): string =>
    `remove_account_access:${String(systemId)}:${String(externalAccountId)}`,
  notify: (notificationId: DbId): string => `notify:${String(notificationId)}`,
  resolveDrift: (driftEventId: DbId): string => `resolve_drift:${String(driftEventId)}`,
} as const;

function deriveIdempotencyKey(task: OutboxTaskInput): string {
  if (task.idempotencyKey !== undefined) {
    if (task.idempotencyKey.trim() === "") {
      throw new AppError("validation", "Outbox idempotencyKey must not be empty", {
        issues: [{ path: "idempotencyKey", message: "Must not be empty" }],
      });
    }
    return task.idempotencyKey;
  }

  switch (task.operation) {
    case "sync_grant":
      if (task.grantStatus === undefined) {
        throw new AppError(
          "validation",
          "Outbox sync_grant requires grantStatus or idempotencyKey",
        );
      }
      return outboxIdempotencyKey.syncGrant(task.grantId, task.grantStatus, task.expiresAt);
    case "issue_vpn_profile":
      return outboxIdempotencyKey.issueVpnProfile(task.grantId);
    case "issue_credential":
      throw new AppError("validation", "Service credential issuance requires an idempotency key");
    case "issue_database_password":
      throw new AppError("validation", "Database password issuance requires an idempotency key");
    case "ensure_account":
      return outboxIdempotencyKey.ensureAccount(task.personId, task.systemId, task.inviteOnly);
    case "disable_account":
      return outboxIdempotencyKey.disableAccount(task.personId, task.systemId);
    case "enable_account":
      return outboxIdempotencyKey.enableAccount(task.personId, task.systemId);
    case "apply_entitlement":
      if (task.revision === undefined) {
        throw new AppError(
          "validation",
          "Outbox apply_entitlement requires revision or idempotencyKey",
        );
      }
      return outboxIdempotencyKey.applyEntitlement(task.entitlementId, task.revision);
    case "refresh_snapshot":
      return outboxIdempotencyKey.refreshSnapshot(task.systemId);
    case "check_connection":
      return outboxIdempotencyKey.checkConnection(task.systemId);
    case "remove_account_access":
      return outboxIdempotencyKey.removeAccountAccess(task.systemId, task.externalAccountId);
    case "notify":
      return outboxIdempotencyKey.notify(task.notificationId);
    case "resolve_drift":
      return outboxIdempotencyKey.resolveDrift(task.driftEventId);
    case "issue_ssh_certificate":
      throw new AppError("validation", "SSH certificate issuance requires an idempotency key");
  }
}

function findSecretKeyInValue(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const nested = findSecretKeyInValue(value[i]);
      if (nested !== undefined) {
        return `${i}.${nested}`;
      }
    }
    return undefined;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, nestedValue] of Object.entries(value as Record<string, unknown>)) {
      if (isSecretKeyName(key)) {
        return key;
      }
      const nested = findSecretKeyInValue(nestedValue);
      if (nested !== undefined) {
        return `${key}.${nested}`;
      }
    }
  }
  return undefined;
}

export function validateOutboxPayload(payload: OutboxPayload | undefined): Json {
  if (payload === undefined) {
    return {};
  }
  const secretPath = findSecretKeyInValue(payload);
  if (secretPath !== undefined) {
    throw new AppError("validation", "Outbox payload must not contain secret fields", {
      issues: [{ path: `payload.${secretPath}`, message: "Secret-like field is forbidden" }],
    });
  }
  return payload as Json;
}

function assertSubjectId(value: string | null, field: string, operation: OutboxOperation): string {
  if (value === null) {
    throw new TaskError("permanent", `Outbox task ${operation} is missing ${field}`);
  }
  return value;
}

function storedVpnProfilePayload(payload: Json): IssueVpnProfilePayload | null {
  const parsed = issueVpnProfilePayloadSchema.safeParse(payload);
  return parsed.success ? parsed.data : null;
}

function storedServiceCredentialPayload(payload: Json): IssueServiceCredentialBody | null {
  const parsed = issueServiceCredentialBodySchema.safeParse(payload);
  return parsed.success ? parsed.data : null;
}

function storedDatabasePasswordPayload(payload: Json): DatabasePasswordOrderBody | null {
  const parsed = databasePasswordOrderBodySchema.safeParse(payload);
  return parsed.success ? parsed.data : null;
}

function mapBaseRow(row: Selectable<OutboxTask>): Omit<OutboxTaskBase, "operation"> {
  const status = row.status as OutboxTaskStatus;
  return {
    id: row.id,
    grantId: row.grant_id,
    personId: row.person_id,
    systemId: row.system_id,
    entitlementId: row.entitlement_id,
    notificationId: row.notification_id,
    driftEventId: row.drift_event_id,
    payload: row.payload,
    idempotencyKey: row.idempotency_key,
    status,
    attempts: row.attempts,
    lastError: row.last_error,
    result: row.result,
    requestedBy: row.requested_by,
    createdAt: row.created_at,
    finishedAt: row.finished_at,
  };
}

const TASK_BUILDERS: {
  [K in OutboxOperation]: (row: Selectable<OutboxTask>) => OutboxTaskFor<K>;
} = {
  sync_grant: (row) => ({
    ...mapBaseRow(row),
    operation: "sync_grant",
    grantId: assertSubjectId(row.grant_id, "grant_id", "sync_grant"),
  }),
  issue_vpn_profile: (row) => ({
    ...mapBaseRow(row),
    operation: "issue_vpn_profile",
    grantId: assertSubjectId(row.grant_id, "grant_id", "issue_vpn_profile"),
    payload: storedVpnProfilePayload(row.payload),
  }),
  issue_credential: (row) => ({
    ...mapBaseRow(row),
    operation: "issue_credential",
    grantId: assertSubjectId(row.grant_id, "grant_id", "issue_credential"),
    payload: storedServiceCredentialPayload(row.payload),
  }),
  issue_database_password: (row) => ({
    ...mapBaseRow(row),
    operation: "issue_database_password",
    grantId: assertSubjectId(row.grant_id, "grant_id", "issue_database_password"),
    payload: storedDatabasePasswordPayload(row.payload),
  }),
  ensure_account: (row) => ({
    ...mapBaseRow(row),
    operation: "ensure_account",
    personId: assertSubjectId(row.person_id, "person_id", "ensure_account"),
    systemId: assertSubjectId(row.system_id, "system_id", "ensure_account"),
  }),
  disable_account: (row) => ({
    ...mapBaseRow(row),
    operation: "disable_account",
    personId: assertSubjectId(row.person_id, "person_id", "disable_account"),
    systemId: assertSubjectId(row.system_id, "system_id", "disable_account"),
  }),
  enable_account: (row) => ({
    ...mapBaseRow(row),
    operation: "enable_account",
    personId: assertSubjectId(row.person_id, "person_id", "enable_account"),
    systemId: assertSubjectId(row.system_id, "system_id", "enable_account"),
  }),
  apply_entitlement: (row) => ({
    ...mapBaseRow(row),
    operation: "apply_entitlement",
    entitlementId: assertSubjectId(row.entitlement_id, "entitlement_id", "apply_entitlement"),
  }),
  refresh_snapshot: (row) => ({
    ...mapBaseRow(row),
    operation: "refresh_snapshot",
    systemId: assertSubjectId(row.system_id, "system_id", "refresh_snapshot"),
  }),
  check_connection: (row) => ({
    ...mapBaseRow(row),
    operation: "check_connection",
    systemId: assertSubjectId(row.system_id, "system_id", "check_connection"),
  }),
  remove_account_access: (row) => ({
    ...mapBaseRow(row),
    operation: "remove_account_access",
    systemId: assertSubjectId(row.system_id, "system_id", "remove_account_access"),
  }),
  notify: (row) => ({
    ...mapBaseRow(row),
    operation: "notify",
    notificationId: assertSubjectId(row.notification_id, "notification_id", "notify"),
  }),
  resolve_drift: (row) => ({
    ...mapBaseRow(row),
    operation: "resolve_drift",
    driftEventId: assertSubjectId(row.drift_event_id, "drift_event_id", "resolve_drift"),
  }),
  issue_ssh_certificate: (row) => ({
    ...mapBaseRow(row),
    operation: "issue_ssh_certificate",
    personId: assertSubjectId(row.person_id, "person_id", "issue_ssh_certificate"),
    systemId: assertSubjectId(row.system_id, "system_id", "issue_ssh_certificate"),
  }),
};

function toTaskForOperation<Op extends OutboxOperation>(
  operation: Op,
  row: Selectable<OutboxTask>,
): OutboxTaskFor<Op> {
  return TASK_BUILDERS[operation](row);
}

function toTaskRecord(row: Selectable<OutboxTask>): OutboxTaskRecord {
  const op = row.operation as OutboxOperation;
  if (!(op in TASK_BUILDERS)) {
    throw new TaskError("permanent", `Unknown outbox operation: ${row.operation}`);
  }
  return TASK_BUILDERS[op](row);
}

function subjectColumnsForInput(task: OutboxTaskInput): {
  grant_id: string | null;
  person_id: string | null;
  system_id: string | null;
  entitlement_id: string | null;
  notification_id: string | null;
  drift_event_id: string | null;
} {
  const base = {
    grant_id: null as string | null,
    person_id: null as string | null,
    system_id: null as string | null,
    entitlement_id: null as string | null,
    notification_id: null as string | null,
    drift_event_id: null as string | null,
  };
  switch (task.operation) {
    case "sync_grant":
    case "issue_vpn_profile":
    case "issue_credential":
    case "issue_database_password":
      return { ...base, grant_id: String(task.grantId) };
    case "ensure_account":
    case "disable_account":
    case "enable_account":
    case "issue_ssh_certificate":
      return {
        ...base,
        person_id: String(task.personId),
        system_id: String(task.systemId),
      };
    case "apply_entitlement":
      return { ...base, entitlement_id: String(task.entitlementId) };
    case "refresh_snapshot":
    case "check_connection":
    case "remove_account_access":
      return { ...base, system_id: String(task.systemId) };
    case "notify":
      return { ...base, notification_id: String(task.notificationId) };
    case "resolve_drift":
      return { ...base, drift_event_id: String(task.driftEventId) };
  }
}

export interface EnqueueOptions {
  outboxConfig?: OutboxRetryConfig;
  defaultExpireInSeconds?: number;
  defaultDeleteAfterSeconds?: number;
  defaultRetentionSeconds?: number;
}

export async function enqueueOutboxTask(
  trx: Transaction<DB>,
  boss: PgBoss,
  task: OutboxTaskInput,
  options: EnqueueOptions = {},
): Promise<OutboxTaskRecord> {
  const idempotencyKey = deriveIdempotencyKey(task);
  let payload = validateOutboxPayload(task.payload);
  if (task.operation === "issue_vpn_profile") {
    const parsed = issueVpnProfilePayloadSchema.safeParse(task.payload ?? { delivery: "email" });
    if (!parsed.success) {
      throw new AppError("validation", "Invalid VPN profile delivery payload");
    }
    payload = parsed.data;
  } else if (task.operation === "issue_credential") {
    const parsed = issueServiceCredentialBodySchema.safeParse(task.payload);
    if (!parsed.success) {
      throw new AppError("validation", "Invalid service credential issuance payload");
    }
    payload = parsed.data;
  } else if (task.operation === "issue_database_password") {
    const parsed = databasePasswordOrderBodySchema.safeParse(task.payload);
    if (!parsed.success) {
      throw new AppError("validation", "Invalid database password issuance payload");
    }
    payload = parsed.data;
  } else if (task.operation === "remove_account_access") {
    const numericId = Number(task.externalAccountId);
    const externalAccountId =
      Number.isSafeInteger(numericId) && numericId > 0 ? numericId : String(task.externalAccountId);
    const base =
      payload !== null && typeof payload === "object" && !Array.isArray(payload) ? payload : {};
    payload = { ...base, externalAccountId };
  }
  const subjects = subjectColumnsForInput(task);
  const cfg = options.outboxConfig ?? DEFAULT_OUTBOX_RETRY_CONFIG;

  const retryLimit = task.retryLimit ?? cfg.retryLimit;
  const retryBackoff = task.retryBackoff ?? true;
  const retryDelay = task.retryDelaySeconds ?? Math.max(0, Math.round(cfg.retryDelay / 1000));
  const retryDelayMax =
    task.retryDelayMaxSeconds ?? Math.max(retryDelay, Math.round(cfg.retryDelayMax / 1000));
  const expireInSeconds =
    task.expireInSeconds ?? options.defaultExpireInSeconds ?? DEFAULT_EXPIRE_IN_SECONDS;
  const deleteAfterSeconds =
    task.deleteAfterSeconds ?? options.defaultDeleteAfterSeconds ?? DEFAULT_DELETE_AFTER_SECONDS;
  const retentionSeconds =
    task.retentionSeconds ?? options.defaultRetentionSeconds ?? DEFAULT_RETENTION_SECONDS;

  if (
    task.operation === "ensure_account" ||
    task.operation === "disable_account" ||
    task.operation === "enable_account"
  ) {
    await lockPersonSystemAccess(trx, String(task.personId), String(task.systemId), {
      personIds:
        task.requestedBy !== undefined && task.requestedBy !== null
          ? [String(task.requestedBy)]
          : [],
    });
  }

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const inserted = await trx
      .insertInto("outbox_task")
      .values({
        operation: task.operation,
        ...subjects,
        payload,
        idempotency_key: idempotencyKey,
        status: "queued",
        requested_by:
          task.requestedBy !== undefined && task.requestedBy !== null
            ? String(task.requestedBy)
            : null,
      })
      .onConflict((oc) => oc.column("idempotency_key").where("status", "=", "queued").doNothing())
      .returningAll()
      .executeTakeFirst();

    if (inserted) {
      await boss.send(
        task.operation,
        { taskId: inserted.id },
        {
          db: fromKysely(trx),
          ...(task.priority !== undefined ? { priority: task.priority } : {}),
          retryLimit,
          retryDelay,
          retryBackoff,
          ...(retryBackoff ? { retryDelayMax } : {}),
          expireInSeconds,
          deleteAfterSeconds,
          retentionSeconds,
        },
      );
      return toTaskRecord(inserted);
    }

    const existing = await trx
      .selectFrom("outbox_task")
      .selectAll()
      .where("idempotency_key", "=", idempotencyKey)
      .where("status", "=", "queued")
      .executeTakeFirst();

    if (existing) {
      return toTaskRecord(existing);
    }
  }

  throw new AppError("conflict", `Unable to enqueue outbox task for key ${idempotencyKey}`, {
    reason: "enqueue_failed",
  });
}

export interface OutboxService {
  enqueue: (trx: Transaction<DB>, task: OutboxTaskInput) => Promise<OutboxTaskRecord>;
}

export interface CreateOutboxOptions extends EnqueueOptions {
  boss: PgBoss;
}

export function createOutbox(options: CreateOutboxOptions): OutboxService {
  return {
    enqueue: (trx, task) => enqueueOutboxTask(trx, options.boss, task, options),
  };
}

export interface OutboxHandlerContext {
  db: DopuskDatabase;
  clock: Clock;
  signal: AbortSignal;
  attempt: number;
  retryCount: number;
  retryLimit: number;
}

export interface OutboxFailureInfo {
  kind: TaskFailureKind;
  message: string;
  code?: string;
  details?: Record<string, JsonValue>;
}

type OutboxOperationHandler<Op extends OutboxOperation = OutboxOperation> = (
  task: OutboxTaskFor<Op>,
  ctx: OutboxHandlerContext,
) => Promise<JsonValue | undefined> | Promise<void>;

// Runs in the same transaction that marks the task done, after the status update is visible.
type OutboxSuccessHandler<Op extends OutboxOperation = OutboxOperation> = (
  trx: Transaction<DB>,
  task: OutboxTaskFor<Op>,
  ctx: { clock: Clock },
) => Promise<void>;

// Runs after the failed status commits, potentially more than once or after a newer task.
// Implementations must be idempotent and check that the task is still the latest for its key.
// RetryOutboxRecovery commits completed work and keeps recovery pending.
type OutboxFailureHandler<Op extends OutboxOperation = OutboxOperation> = (
  trx: Transaction<DB>,
  task: OutboxTaskFor<Op>,
  error: OutboxFailureInfo,
  ctx: { clock: Clock },
) => Promise<void>;

export interface OutboxOperationRegistration<Op extends OutboxOperation = OutboxOperation> {
  execute: OutboxOperationHandler<Op>;
  onSuccess?: OutboxSuccessHandler<Op>;
  onFailure?: OutboxFailureHandler<Op>;
}

interface InternalRegisteredOperation {
  execute: (
    row: Selectable<OutboxTask>,
    ctx: OutboxHandlerContext,
  ) => Promise<JsonValue | undefined> | Promise<void>;
  onSuccess?: (
    trx: Transaction<DB>,
    row: Selectable<OutboxTask>,
    ctx: { clock: Clock },
  ) => Promise<void>;
  onFailure?: (
    trx: Transaction<DB>,
    row: Selectable<OutboxTask>,
    error: OutboxFailureInfo,
    ctx: { clock: Clock },
  ) => Promise<void>;
}

export interface OutboxRegistry {
  register: <Op extends OutboxOperation>(
    operation: Op,
    registration: OutboxOperationRegistration<Op>,
  ) => OutboxRegistry;
  has: (operation: OutboxOperation) => boolean;
  operations: () => OutboxOperation[];
  getInternal: (operation: OutboxOperation) => InternalRegisteredOperation | undefined;
}

export function createOutboxRegistry(): OutboxRegistry {
  const entries = new Map<OutboxOperation, InternalRegisteredOperation>();

  const registry: OutboxRegistry = {
    register<Op extends OutboxOperation>(
      operation: Op,
      registration: OutboxOperationRegistration<Op>,
    ): OutboxRegistry {
      if (entries.has(operation)) {
        throw new Error(`Outbox handler for operation "${operation}" is already registered`);
      }
      entries.set(operation, {
        execute: (row, ctx) => registration.execute(toTaskForOperation(operation, row), ctx),
        ...(registration.onSuccess
          ? {
              onSuccess: (trx, row, ctx) =>
                registration.onSuccess?.(trx, toTaskForOperation(operation, row), ctx) ??
                Promise.resolve(),
            }
          : {}),
        ...(registration.onFailure
          ? {
              onFailure: (trx, row, error, ctx) =>
                registration.onFailure?.(trx, toTaskForOperation(operation, row), error, ctx) ??
                Promise.resolve(),
            }
          : {}),
      });
      return registry;
    },
    has: (operation) => entries.has(operation),
    operations: () => [...entries.keys()],
    getInternal: (operation) => entries.get(operation),
  };

  return registry;
}

interface ScheduleHandlerContext {
  db: DopuskDatabase;
  clock: Clock;
  signal: AbortSignal;
  // Payload of the job: empty for a cron run, set for a job queued on the schedule's queue.
  data?: unknown;
}

export type ScheduledTaskHandler = (ctx: ScheduleHandlerContext) => Promise<void>;

export interface WorkerScheduleOptions extends ScheduleOptions {
  pollingIntervalSeconds?: number;
}

export interface WorkerScheduleRegistration {
  name: string;
  cron: string;
  handler: ScheduledTaskHandler;
  options?: WorkerScheduleOptions;
}

export interface OutboxMetricsRecorder {
  onAttempt?: (operation: OutboxOperation) => void;
  onOutcome?: (
    operation: OutboxOperation,
    outcome: "done" | "retry" | "failed" | "redelivery",
  ) => void;
}

export interface OutboxMetricsSnapshot {
  queueDepth: number;
  queueDepthByOperation: Record<OutboxOperation, number>;
  oldestPendingAgeSeconds: number;
}

export async function collectOutboxMetrics(
  db: DopuskDatabase,
  clock: Clock,
): Promise<OutboxMetricsSnapshot> {
  const queueDepthByOperation = Object.fromEntries(
    OUTBOX_OPERATIONS.map((op) => [op, 0]),
  ) as Record<OutboxOperation, number>;

  const queuedRows = await db
    .selectFrom("outbox_task")
    .select((eb) => [
      "operation",
      eb.fn.count<string>("id").as("cnt"),
      eb.fn.min<Date>("created_at").as("oldest"),
    ])
    .where("status", "=", "queued")
    .groupBy("operation")
    .execute();

  let queueDepth = 0;
  let oldestMs: number | null = null;

  for (const row of queuedRows) {
    const count = Number(row.cnt);
    queueDepth += count;
    const op = row.operation as OutboxOperation;
    if (op in queueDepthByOperation) {
      queueDepthByOperation[op] = count;
    }
    if (row.oldest !== null) {
      const ts = new Date(row.oldest).getTime();
      if (!Number.isNaN(ts) && (oldestMs === null || ts < oldestMs)) {
        oldestMs = ts;
      }
    }
  }

  const oldestPendingAgeSeconds =
    oldestMs === null ? 0 : Math.max(0, (clock.now().getTime() - oldestMs) / 1000);

  return {
    queueDepth,
    queueDepthByOperation,
    oldestPendingAgeSeconds,
  };
}

export interface WorkerLogger {
  info: (message: string, details?: unknown) => void;
  error: (message: string, details?: unknown) => void;
}

export interface WorkerRunnerDeps {
  db: DopuskDatabase;
  boss: PgBoss;
  clock: Clock;
  registry: OutboxRegistry;
  schedules?: readonly WorkerScheduleRegistration[];
  secretValues?: readonly string[];
  metrics?: OutboxMetricsRecorder;
  logger?: WorkerLogger;
  pollingIntervalSeconds?: number;
  localConcurrency?: number;
}

export interface WorkerRunner {
  schedule: (
    name: string,
    cron: string,
    handler: ScheduledTaskHandler,
    options?: WorkerScheduleOptions,
  ) => Promise<void>;
  start: () => Promise<void>;
  stop: () => Promise<void>;
}

interface OutboxJobPayload {
  taskId?: string;
}

function isOutboxPayload(data: unknown): data is OutboxJobPayload {
  return data !== null && typeof data === "object";
}

// Handlers wrap a connector error into TaskError and keep the original as `cause`.
function retryAfterMsOf(error: unknown): number | undefined {
  for (let current = error; current instanceof Error; current = current.cause) {
    if (current instanceof ConnectorError && current.retryAfterMs !== undefined) {
      return current.retryAfterMs;
    }
  }
  return undefined;
}

export function createWorkerRunner(deps: WorkerRunnerDeps): WorkerRunner {
  const logger: WorkerLogger = deps.logger ?? {
    info: (message, details) => {
      if (details !== undefined) {
        console.info(`[worker] ${message}`, details);
      } else {
        console.info(`[worker] ${message}`);
      }
    },
    error: (message, details) => {
      const detailText = details instanceof Error ? details.message : details;
      console.error(`[worker] ${message}`, detailText ?? "");
    },
  };
  const secretValues = deps.secretValues ?? [];
  const pollingIntervalSeconds = deps.pollingIntervalSeconds ?? DEFAULT_POLLING_INTERVAL_SECONDS;
  const localConcurrency = deps.localConcurrency ?? DEFAULT_LOCAL_CONCURRENCY;
  const registeredSchedules: WorkerScheduleRegistration[] = [...(deps.schedules ?? [])];
  const activatedScheduleKeys = new Set<string>();
  let started = false;
  let reconciliationTimer: ReturnType<typeof setInterval> | undefined;
  let reconciliation: Promise<void> | undefined;
  const activeFailureHandlers = new Set<string>();
  const failureAttemptOrder = new Map<string, number>();
  const failureCooldowns = new Map<string, ReturnType<typeof setTimeout>>();
  let failureAttemptSequence = 0;

  const pendingFailurePrefix = "[outbox failure handler pending] ";
  const safeFailureMessage = (message: string): string => {
    const redacted = redactSecrets(message, secretValues);
    return redacted.startsWith(pendingFailurePrefix) ? ` ${redacted}` : redacted;
  };
  const failureCode = (operation: OutboxOperation, code: string | null | undefined) => {
    if (operation === "check_connection") {
      const parsed = connectorErrorReasonSchema.safeParse(code);
      return parsed.success ? parsed.data : "system_unavailable";
    }
    return code ? redactSecrets(code, secretValues) : undefined;
  };
  const redactJsonValue = (value: JsonValue): JsonValue => {
    if (typeof value === "string") {
      return redactSecrets(value, secretValues);
    }
    if (Array.isArray(value)) {
      return value.map((item) => redactJsonValue(item));
    }
    if (value !== null && typeof value === "object") {
      const out: Record<string, JsonValue> = {};
      for (const [key, entry] of Object.entries(value)) {
        if (entry !== undefined) {
          out[key] = redactJsonValue(entry);
        }
      }
      return out;
    }
    return value;
  };
  const sanitizeFailureDetails = (value: unknown): Record<string, JsonValue> | undefined => {
    if (
      value === null ||
      value === undefined ||
      typeof value !== "object" ||
      Array.isArray(value)
    ) {
      return undefined;
    }
    const out: Record<string, JsonValue> = {};
    for (const [key, entry] of Object.entries(value as Record<string, JsonValue | undefined>)) {
      if (entry !== undefined) {
        out[key] = redactJsonValue(entry);
      }
    }
    return Object.keys(out).length > 0 ? out : undefined;
  };
  const toFailureResult = (failure: OutboxFailureInfo): Json => ({
    ...(failure.details ?? {}),
    kind: failure.kind,
    ...(failure.code !== undefined ? { code: failure.code } : {}),
  });

  const reconcileFailures = async (): Promise<void> => {
    const jobs = await sql<{
      task_id: string;
      operation: OutboxOperation;
      status: string;
      last_error: string | null;
      kind: string | null;
      message: string | null;
      code: string | null;
      details: Json | null;
    }>`
      SELECT t.id::text AS task_id, t.operation, t.status, t.last_error,
             failed.output->>'kind' AS kind, failed.output->>'message' AS message,
             failed.output->>'code' AS code, failed.output->'details' AS details
      FROM outbox_task t
      LEFT JOIN LATERAL (
        SELECT j.output FROM pgboss.job j
        WHERE j.name = t.operation AND j.data->>'taskId' = t.id::text AND j.state = 'failed'
        ORDER BY j.completed_on DESC LIMIT 1
      ) failed ON true
      WHERE (t.status = 'failed' AND t.last_error LIKE ${`${pendingFailurePrefix}%`})
         OR (t.status = 'queued' AND NOT EXISTS (
          SELECT 1 FROM pgboss.job pending
          WHERE pending.name = t.operation AND pending.data->>'taskId' = t.id::text
            AND pending.state IN ('created', 'retry', 'active')
        ))
    `.execute(deps.db);
    const pendingIds = new Set(jobs.rows.map((job) => job.task_id));
    for (const taskId of failureAttemptOrder.keys()) {
      if (!pendingIds.has(taskId) && !activeFailureHandlers.has(taskId)) {
        failureAttemptOrder.delete(taskId);
      }
    }
    jobs.rows.sort(
      (a, b) =>
        (failureAttemptOrder.get(a.task_id) ?? 0) - (failureAttemptOrder.get(b.task_id) ?? 0),
    );
    for (const job of jobs.rows) {
      if (!started) return;
      const registration = deps.registry.getInternal(job.operation);
      if (!registration) continue;
      let failure: OutboxFailureInfo;
      if (job.status === "failed" && job.last_error?.startsWith(pendingFailurePrefix)) {
        let stored: unknown;
        try {
          stored = JSON.parse(job.last_error.slice(pendingFailurePrefix.length));
        } catch {
          logger.error("invalid pending outbox failure", { taskId: job.task_id });
          continue;
        }
        if (
          !stored ||
          typeof stored !== "object" ||
          !("kind" in stored) ||
          !("message" in stored) ||
          typeof stored.message !== "string" ||
          (stored.kind !== "retryable" && stored.kind !== "permanent")
        ) {
          logger.error("invalid pending outbox failure", { taskId: job.task_id });
          continue;
        }
        const code = failureCode(
          job.operation,
          "code" in stored && typeof stored.code === "string" ? stored.code : undefined,
        );
        const details = "details" in stored ? sanitizeFailureDetails(stored.details) : undefined;
        failure = {
          kind: stored.kind,
          message: safeFailureMessage(stored.message),
          ...(code !== undefined ? { code } : {}),
          ...(details !== undefined ? { details } : {}),
        };
      } else {
        const code = failureCode(job.operation, job.code);
        const details = sanitizeFailureDetails(job.details);
        failure = {
          kind: job.kind === "permanent" ? "permanent" : "retryable",
          message: safeFailureMessage(
            job.message ?? job.last_error ?? "Task failed after its final attempt",
          ),
          ...(code !== undefined ? { code } : {}),
          ...(details !== undefined ? { details } : {}),
        };
      }
      const pendingValue = pendingFailurePrefix + JSON.stringify(failure);
      if (job.status === "queued") {
        const failed = await deps.db
          .updateTable("outbox_task")
          .set({
            status: "failed",
            last_error: registration.onFailure ? pendingValue : failure.message,
            result: toFailureResult(failure),
            finished_at: deps.clock.now(),
          })
          .where("id", "=", job.task_id)
          .where("status", "=", "queued")
          .returning("id")
          .executeTakeFirst();
        if (failed) deps.metrics?.onOutcome?.(job.operation, "failed");
      }
      if (
        !registration.onFailure ||
        activeFailureHandlers.has(job.task_id) ||
        failureCooldowns.has(job.task_id) ||
        activeFailureHandlers.size >= localConcurrency
      )
        continue;
      activeFailureHandlers.add(job.task_id);
      failureAttemptOrder.set(job.task_id, ++failureAttemptSequence);
      const expectedPending = job.status === "queued" ? pendingValue : job.last_error;
      let failureTrx: Transaction<DB> | undefined;
      void deps.db
        .transaction()
        .execute(async (trx) => {
          failureTrx = trx;
          const locked = await trx
            .selectFrom("outbox_task")
            .select("id")
            .where("id", "=", job.task_id)
            .where("status", "=", "failed")
            .where("last_error", "=", expectedPending)
            .forUpdate()
            .skipLocked()
            .executeTakeFirst();
          if (!locked) return;
          const row = await trx
            .updateTable("outbox_task")
            .set({ last_error: failure.message })
            .where("id", "=", locked.id)
            .returningAll()
            .executeTakeFirstOrThrow();
          try {
            await registration.onFailure?.(trx, row, failure, { clock: deps.clock });
          } catch (error) {
            if (!(error instanceof RetryOutboxRecovery)) throw error;
            await trx
              .updateTable("outbox_task")
              .set({ last_error: expectedPending })
              .where("id", "=", row.id)
              .execute();
            return error;
          }
        })
        .then((recoveryError) => {
          if (failureTrx) {
            flushTransactionAuditLogs(failureTrx, deps.logger);
          }
          if (recoveryError) throw recoveryError;
          failureAttemptOrder.delete(job.task_id);
        })
        .catch((error: unknown) => {
          if (failureTrx) {
            discardTransactionAuditLogs(failureTrx);
          }
          if (started) {
            const timer = setTimeout(
              () => {
                failureCooldowns.delete(job.task_id);
              },
              Math.max(1_000, pollingIntervalSeconds * 2_000),
            );
            failureCooldowns.set(job.task_id, timer);
          }
          logger.error(
            "outbox failure handler failed",
            redactSecrets(error instanceof Error ? error.message : String(error), secretValues),
          );
        })
        .finally(() => {
          activeFailureHandlers.delete(job.task_id);
        });
    }
  };

  const handleJob = async (
    operation: OutboxOperation,
    registration: InternalRegisteredOperation,
    job: JobWithMetadata<OutboxJobPayload>,
  ): Promise<JobResult> => {
    const recordSpanError = captureActiveSpanErrorRecorder();
    const taskId = isOutboxPayload(job.data) ? job.data.taskId : undefined;
    if (!taskId) {
      return {
        id: job.id,
        status: "deadletter",
        output: { message: "Missing taskId in outbox job payload" },
      };
    }

    const row = await deps.db
      .selectFrom("outbox_task")
      .selectAll()
      .where("id", "=", taskId)
      .executeTakeFirst();

    if (row?.status !== "queued") {
      deps.metrics?.onOutcome?.(operation, "redelivery");
      return { id: job.id, status: "completed" };
    }

    const nextAttempt = Math.max(row.attempts + 1, job.retryCount + 1);
    const claimedRow = await deps.db
      .updateTable("outbox_task")
      .set({ attempts: nextAttempt })
      .where("id", "=", row.id)
      .where("status", "=", "queued")
      .returningAll()
      .executeTakeFirst();

    if (!claimedRow) {
      deps.metrics?.onOutcome?.(operation, "redelivery");
      return { id: job.id, status: "completed" };
    }

    deps.metrics?.onAttempt?.(operation);
    const startedMs = performance.now();

    const recordFailure = (
      failureError: unknown,
      fields: {
        kind: TaskFailureKind;
        code: string | undefined;
        terminal: boolean;
        safeMessage: string;
      },
    ): void => {
      const duration_ms = Math.round(performance.now() - startedMs);
      logger.error("outbox task failed", {
        operation,
        taskId: claimedRow.id,
        jobId: job.id,
        ...(claimedRow.grant_id !== null ? { grantId: claimedRow.grant_id } : {}),
        ...(claimedRow.person_id !== null ? { personId: claimedRow.person_id } : {}),
        ...(claimedRow.system_id !== null ? { systemId: claimedRow.system_id } : {}),
        ...(claimedRow.entitlement_id !== null ? { entitlementId: claimedRow.entitlement_id } : {}),
        attempt: nextAttempt,
        retryCount: job.retryCount,
        retryLimit: job.retryLimit,
        kind: fields.kind,
        ...(fields.code !== undefined ? { code: fields.code } : {}),
        terminal: fields.terminal,
        duration_ms,
        error: fields.safeMessage,
      });
      recordSpanError(failureError, fields.safeMessage, secretValues);
    };

    const timeoutMessage = "Task attempt aborted after timeout";
    let timeoutRecorded = false;
    const recordTimeout = (abortError?: unknown): void => {
      if (timeoutRecorded) return;
      timeoutRecorded = true;
      recordFailure(abortError, {
        kind: "retryable",
        code: failureCode(operation, undefined),
        terminal: job.retryCount >= job.retryLimit,
        safeMessage: timeoutMessage,
      });
    };

    const onAbort = (): void => {
      recordTimeout(job.signal.reason);
    };
    // Record abort immediately while the pg-boss process span is still active,
    // even if registration.execute ignores job.signal and returns late or hangs.
    if (job.signal.aborted) {
      onAbort();
    } else {
      job.signal.addEventListener("abort", onAbort, { once: true });
    }

    const timeoutResult = (abortError?: unknown): JobResult => {
      const code = failureCode(operation, undefined);
      recordTimeout(abortError);
      return {
        id: job.id,
        status: "failed",
        output: {
          kind: "retryable",
          message: timeoutMessage,
          ...(code !== undefined ? { code } : {}),
        },
      };
    };

    try {
      const result = await registration.execute(claimedRow, {
        db: deps.db,
        clock: deps.clock,
        signal: job.signal,
        attempt: nextAttempt,
        retryCount: job.retryCount,
        retryLimit: job.retryLimit,
      });

      // Avoid overwriting a newer retry if pg-boss already expired this attempt.
      if (job.signal.aborted) {
        return timeoutResult(job.signal.reason);
      }

      if (registration.onSuccess) {
        let successTrx: Transaction<DB> | undefined;
        try {
          const completed = await deps.db.transaction().execute(async (trx) => {
            successTrx = trx;
            const doneRow = await trx
              .updateTable("outbox_task")
              .set({
                status: "done",
                result: result === undefined ? null : (result as Json),
                last_error: null,
                finished_at: deps.clock.now(),
              })
              .where("id", "=", claimedRow.id)
              .where("status", "=", "queued")
              .where("attempts", "=", nextAttempt)
              .returningAll()
              .executeTakeFirst();
            if (!doneRow) {
              return false;
            }
            await registration.onSuccess?.(trx, doneRow, { clock: deps.clock });
            return true;
          });
          if (successTrx) {
            flushTransactionAuditLogs(successTrx, deps.logger);
          }
          if (completed) {
            deps.metrics?.onOutcome?.(operation, "done");
          }
        } catch (error) {
          if (successTrx) {
            discardTransactionAuditLogs(successTrx);
          }
          throw error;
        }
      } else {
        await deps.db
          .updateTable("outbox_task")
          .set({
            status: "done",
            result: result === undefined ? null : (result as Json),
            last_error: null,
            finished_at: deps.clock.now(),
          })
          .where("id", "=", claimedRow.id)
          .where("status", "=", "queued")
          .where("attempts", "=", nextAttempt)
          .execute();
        deps.metrics?.onOutcome?.(operation, "done");
      }

      return {
        id: job.id,
        status: "completed",
        ...(result !== undefined ? { output: result } : {}),
      };
    } catch (error) {
      if (job.signal.aborted) {
        return timeoutResult(error);
      }
      const kind: TaskFailureKind = error instanceof TaskError ? error.kind : "retryable";
      const code = failureCode(operation, error instanceof TaskError ? error.code : undefined);
      const details =
        error instanceof TaskError ? sanitizeFailureDetails(error.details) : undefined;
      const rawMessage = error instanceof Error ? error.message : String(error);
      const safeMessage = safeFailureMessage(rawMessage);
      const isTerminal = kind === "permanent" || job.retryCount >= job.retryLimit;

      recordFailure(error, { kind, code, terminal: isTerminal, safeMessage });

      if (!isTerminal) {
        const keepVpnReservation =
          operation === "issue_vpn_profile" &&
          storedVpnProfilePayload(claimedRow.payload)?.delivery === "download";
        await deps.db
          .updateTable("outbox_task")
          .set({
            last_error: safeMessage,
            ...(keepVpnReservation
              ? {}
              : {
                  result: toFailureResult({
                    kind,
                    message: safeMessage,
                    ...(code ? { code } : {}),
                    ...(details ? { details } : {}),
                  }),
                }),
          })
          .where("id", "=", claimedRow.id)
          .where("status", "=", "queued")
          .where("attempts", "=", nextAttempt)
          .execute();

        deps.metrics?.onOutcome?.(operation, "retry");
        const output = {
          kind,
          message: safeMessage,
          ...(code ? { code } : {}),
          ...(details ? { details } : {}),
        };
        const retryAfterMs = retryAfterMsOf(error);
        const retryAfterSeconds =
          retryAfterMs === undefined ? undefined : Math.ceil(retryAfterMs / 1000);
        // A hint longer than the queue's longest pause is ignored; without backoff the job carries
        // none, so the outbox default applies.
        const retryDelayMax = job.retryDelayMax ?? DEFAULT_OUTBOX_RETRY_CONFIG.retryDelayMax / 1000;
        if (retryAfterSeconds !== undefined && retryAfterSeconds <= retryDelayMax) {
          // pg-boss schedules the retry from the queue options and edits only jobs that are not
          // active: settle this attempt first, then move the start to the delay the external
          // system asked for, unless the scheduled retry is already later.
          await deps.boss.fail(operation, { id: job.id, retryCount: job.retryCount }, output);
          try {
            const retry = await deps.boss.getJobById(operation, job.id);
            // Both timestamps come from the database: pg-boss schedules on its clock, not on `clock`.
            const dbNow = await sql<{ now: Date }>`SELECT now() AS now`.execute(deps.db);
            const dbNowMs = dbNow.rows[0]?.now.getTime() ?? 0;
            if (retry && dbNowMs + retryAfterSeconds * 1000 > retry.startAfter.getTime()) {
              await deps.boss.update(operation, undefined, {
                id: job.id,
                startAfter: retryAfterSeconds,
              });
            }
          } catch (rescheduleError) {
            // The retry is already scheduled by `fail`: a failed move leaves it on the queue pause.
            logger.error(
              "outbox retry-after reschedule failed",
              redactSecrets(
                rescheduleError instanceof Error
                  ? rescheduleError.message
                  : String(rescheduleError),
                secretValues,
              ),
            );
          }
        }
        return { id: job.id, status: "failed", output };
      }

      const failure: OutboxFailureInfo = {
        kind,
        message: safeMessage,
        ...(code ? { code } : {}),
        ...(details ? { details } : {}),
      };
      const failed = await deps.db
        .updateTable("outbox_task")
        .set({
          status: "failed",
          last_error: registration.onFailure
            ? pendingFailurePrefix + JSON.stringify(failure)
            : safeMessage,
          result: toFailureResult(failure),
          finished_at: deps.clock.now(),
        })
        .where("id", "=", claimedRow.id)
        .where("status", "=", "queued")
        .where("attempts", "=", nextAttempt)
        .returning("id")
        .executeTakeFirst();
      if (failed) deps.metrics?.onOutcome?.(operation, "failed");
      return {
        id: job.id,
        status: kind === "permanent" ? "deadletter" : "failed",
        output: {
          kind,
          message: safeMessage,
          ...(code ? { code } : {}),
          ...(details ? { details } : {}),
        },
      };
    } finally {
      job.signal.removeEventListener("abort", onAbort);
    }
  };

  const scheduleKey = (name: string, key = ""): string => JSON.stringify([name, key]);

  const activateSchedule = async (reg: WorkerScheduleRegistration): Promise<void> => {
    const key = scheduleKey(reg.name, reg.options?.key);
    if (activatedScheduleKeys.has(key)) {
      return;
    }

    await deps.boss.createQueue(reg.name);
    const { pollingIntervalSeconds: customPoll, ...scheduleOptions } = reg.options ?? {};
    await deps.boss.schedule(
      reg.name,
      reg.cron,
      {},
      {
        ...(reg.cron.trim().split(/\s+/).length === 6 ? { precision: "second" as const } : {}),
        ...scheduleOptions,
      },
    );
    await deps.boss.work(
      reg.name,
      {
        batchSize: 1,
        pollingIntervalSeconds: customPoll ?? pollingIntervalSeconds,
      },
      async (jobs) => {
        for (const job of jobs) {
          await reg.handler({
            db: deps.db,
            clock: deps.clock,
            signal: job.signal,
            data: job.data,
          });
        }
      },
    );
    activatedScheduleKeys.add(key);
  };

  return {
    schedule: async (name, cron, handler, options) => {
      const reg: WorkerScheduleRegistration = { name, cron, handler, options };
      registeredSchedules.push(reg);
      if (started) {
        await activateSchedule(reg);
      }
    },
    start: async () => {
      if (started) return;
      if (deps.boss.listenerCount("error") === 0) {
        deps.boss.on("error", (err) => {
          logger.error("pg-boss error", redactSecrets(err.message, secretValues));
        });
      }
      await deps.boss.start();
      started = true;

      for (const operation of deps.registry.operations()) {
        const registration = deps.registry.getInternal(operation);
        if (!registration) continue;
        await deps.boss.work(
          operation,
          {
            batchSize: 1,
            includeMetadata: true,
            perJobResults: true,
            localConcurrency,
            pollingIntervalSeconds,
          } as const,
          async (jobs) => {
            const results: JobResult[] = [];
            for (const job of jobs) {
              results.push(
                await handleJob(operation, registration, job as JobWithMetadata<OutboxJobPayload>),
              );
            }
            return results;
          },
        );
      }

      if (deps.schedules !== undefined) {
        const desiredScheduleKeys = new Set(
          registeredSchedules.map((reg) => scheduleKey(reg.name, reg.options?.key)),
        );
        const existingSchedules = await deps.boss.getSchedules();
        for (const existing of existingSchedules) {
          const existingKey = existing.key ?? "";
          if (!desiredScheduleKeys.has(scheduleKey(existing.name, existingKey))) {
            await deps.boss.unschedule(existing.name, existingKey);
          }
        }
      }

      for (const sched of registeredSchedules) {
        await activateSchedule(sched);
      }
      const runReconciliation = () => {
        if (reconciliation) return;
        reconciliation = reconcileFailures()
          .catch((error: unknown) => {
            logger.error(
              "outbox reconciliation failed",
              redactSecrets(error instanceof Error ? error.message : String(error), secretValues),
            );
          })
          .finally(() => {
            reconciliation = undefined;
          });
      };
      runReconciliation();
      reconciliationTimer = setInterval(runReconciliation, pollingIntervalSeconds * 1000);
    },
    stop: async () => {
      if (!started) return;
      started = false;
      activatedScheduleKeys.clear();
      clearInterval(reconciliationTimer);
      await reconciliation;
      for (const timer of failureCooldowns.values()) clearTimeout(timer);
      failureCooldowns.clear();
      failureAttemptOrder.clear();
      await deps.boss.stop();
    },
  };
}
