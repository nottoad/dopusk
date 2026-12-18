import { systemClock } from "@dopusk/config";
import type { ConnectorSchemaMap } from "@dopusk/connector-kit";
import type {
  ConnectorErrorReason,
  OffboardBody,
  OffboardingProgress,
  OffboardOwnershipTransfer,
  OffboardRetryResponse,
  RequestDetail,
  RequestStatus,
} from "@dopusk/contract";
import type { DB, DopuskDatabase, Json, Person, Request } from "@dopusk/db";
import { getAppLogger, getMeter } from "@dopusk/observability";
import type { Selectable, Transaction } from "kysely";
import type { Actor } from "../actor";
import {
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
  type AuditedTransactionContext,
  type AuditLogger,
  type AuditReceipt,
  auditedTransaction,
} from "../audit";
import { isUserBanned, requireAdmin } from "../auth";
import { revokeBundleGrantsForOffboarding } from "../bundles/grants";
import { recalculateRequestStatuses } from "../catalog/request-status";
import type { Clock } from "../clock";
import { closePasswordOrdersForPerson } from "../database-password/close";
import { AppError } from "../errors";
import { revokeGrantDevices } from "../grants/devices";
import { releaseLiveSources } from "../grants/sources";
import { cancelUndeliveredItems } from "../grants/undelivered";
import type { OutboxService } from "../outbox";
import { buildRequestDetail } from "../requests/read";
import {
  type DisableTask,
  loadOffboardingDisableTasks,
  loadOffboardingGrantIds,
  loadOffboardingScope,
  type OffboardingScope,
} from "./scope";
import {
  accountStepResults,
  extractTaskErrorReason,
  selectLatestTasksByKey,
  toStepSystem,
} from "./steps";

export const DISABLE_ACCOUNT_PRIORITY = 100;

export type AuditRecorder = AuditedTransactionContext["audit"];

const MAX_PG_BIGINT = 9_223_372_036_854_775_807n;
const MAX_DEADLOCK_ATTEMPTS = 5;
const PG_DEADLOCK_SQLSTATE = "40P01";
const OFFBOARDING_DURATION_BUCKETS_SECONDS = [0.5, 1, 2.5, 5, 10, 30, 60, 120, 300, 600];

interface OffboardingCompletedNotifyEvent {
  event: "offboarding.completed";
  dedupeKey: string;
  payload: {
    personId: number;
    personName: string;
    completedAt: string;
    revokedCount: number;
    failedCount: number;
  };
}

export type OffboardingNotifier = (
  trx: Transaction<DB>,
  event: OffboardingCompletedNotifyEvent,
) => Promise<unknown>;

export interface OffboardOptions {
  clock?: Clock;
  correlationId?: string;
  logger?: AuditLogger;
  secretValues?: readonly string[];
  outbox: OutboxService;
  connectorSchemas: ConnectorSchemaMap;
  notify?: OffboardingNotifier;
  onOffboardingDuration?: (durationSeconds: number) => void;
}

export interface OffboardingRecalculateOptions {
  notify?: OffboardingNotifier;
  onOffboardingDuration?: (durationSeconds: number) => void;
}

function isDeadlockError(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current !== null && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    if ("code" in current && current.code === PG_DEADLOCK_SQLSTATE) {
      return true;
    }
    current = "cause" in current ? current.cause : null;
  }
  return false;
}

export async function withDeadlockRetry<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      if (!isDeadlockError(error) || attempt >= MAX_DEADLOCK_ATTEMPTS) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 15 * attempt));
    }
  }
}

function normalizePositiveId(id: number, path: string, label: string): string {
  if (!Number.isSafeInteger(id) || id <= 0 || BigInt(id) > MAX_PG_BIGINT) {
    throw new AppError("validation", `Invalid ${label}`, {
      issues: [{ path, message: "Expected a positive integer" }],
    });
  }
  return String(id);
}

export function normalizePersonId(id: number): string {
  return normalizePositiveId(id, "id", "person ID");
}

export interface NormalizedOwnershipTransfer {
  readonly defaultToPersonId?: string;
  readonly systems: ReadonlyMap<string, { toPersonId: string; path: string }>;
  readonly entitlements: ReadonlyMap<string, { toPersonId: string; path: string }>;
  readonly serviceIdentities: ReadonlyMap<string, { toPersonId: string; path: string }>;
  readonly uniqueRecipientIds: readonly string[];
  readonly recipientPaths: ReadonlyMap<string, string>;
}

export interface LockedRecipientRow {
  readonly id: string;
  readonly login: string;
  readonly full_name: string;
  readonly kind: string;
  readonly status: string;
  readonly merged_into: string | null;
}

interface TransferredSystemOwnershipAudit {
  readonly systemId: number;
  readonly systemCode: string;
  readonly systemName: string;
  readonly toPersonId: number;
  readonly toPersonLogin: string;
  readonly toPersonName: string;
}

interface TransferredEntitlementOwnershipAudit {
  readonly entitlementId: number;
  readonly entitlementCode: string;
  readonly entitlementName: string;
  readonly systemCode: string;
  readonly toPersonId: number;
  readonly toPersonLogin: string;
  readonly toPersonName: string;
}

interface TransferredServiceIdentityAudit {
  readonly personId: number;
  readonly personLogin: string;
  readonly personName: string;
  readonly toPersonId: number;
  readonly toPersonLogin: string;
  readonly toPersonName: string;
}

export function normalizeOwnershipTransfer(
  raw: OffboardOwnershipTransfer | undefined,
  targetPersonId: string,
): NormalizedOwnershipTransfer | undefined {
  if (!raw) {
    return undefined;
  }

  const recipientPaths = new Map<string, string>();
  const registerRecipient = (rawId: number, path: string): string => {
    const normalized = normalizePositiveId(rawId, path, "recipient person ID");
    if (normalized === targetPersonId) {
      throw new AppError("validation", "Cannot transfer ownership to the offboarded person", {
        issues: [{ path, message: "Recipient must differ from the offboarded person" }],
      });
    }
    if (!recipientPaths.has(normalized)) {
      recipientPaths.set(normalized, path);
    }
    return normalized;
  };

  const defaultToPersonId =
    raw.defaultToPersonId !== undefined
      ? registerRecipient(raw.defaultToPersonId, "ownershipTransfer.defaultToPersonId")
      : undefined;

  const systems = new Map<string, { toPersonId: string; path: string }>();
  if (raw.systems) {
    for (let i = 0; i < raw.systems.length; i += 1) {
      const entry = raw.systems[i];
      if (!entry) continue;
      const codePath = `ownershipTransfer.systems.${i}.systemCode`;
      if (entry.systemCode.length === 0 || entry.systemCode.includes("\0")) {
        throw new AppError("validation", "Invalid systemCode in ownership transfer", {
          issues: [{ path: codePath, message: "Must be a non-empty string without NUL bytes" }],
        });
      }
      if (systems.has(entry.systemCode)) {
        throw new AppError("validation", "Duplicate systemCode in ownership transfer", {
          issues: [{ path: codePath, message: "Duplicate systemCode in ownership transfer" }],
        });
      }
      const toPersonId = registerRecipient(
        entry.toPersonId,
        `ownershipTransfer.systems.${i}.toPersonId`,
      );
      systems.set(entry.systemCode, { toPersonId, path: codePath });
    }
  }

  const entitlements = new Map<string, { toPersonId: string; path: string }>();
  if (raw.entitlements) {
    for (let i = 0; i < raw.entitlements.length; i += 1) {
      const entry = raw.entitlements[i];
      if (!entry) continue;
      const entPath = `ownershipTransfer.entitlements.${i}.entitlementId`;
      const entId = normalizePositiveId(entry.entitlementId, entPath, "entitlement ID");
      if (entitlements.has(entId)) {
        throw new AppError("validation", "Duplicate entitlementId in ownership transfer", {
          issues: [{ path: entPath, message: "Duplicate entitlementId in ownership transfer" }],
        });
      }
      const toPersonId = registerRecipient(
        entry.toPersonId,
        `ownershipTransfer.entitlements.${i}.toPersonId`,
      );
      entitlements.set(entId, { toPersonId, path: entPath });
    }
  }

  const serviceIdentities = new Map<string, { toPersonId: string; path: string }>();
  if (raw.serviceIdentities) {
    for (let i = 0; i < raw.serviceIdentities.length; i += 1) {
      const entry = raw.serviceIdentities[i];
      if (!entry) continue;
      const siPath = `ownershipTransfer.serviceIdentities.${i}.personId`;
      const siId = normalizePositiveId(entry.personId, siPath, "service identity ID");
      if (serviceIdentities.has(siId)) {
        throw new AppError("validation", "Duplicate personId in ownership transfer", {
          issues: [{ path: siPath, message: "Duplicate personId in ownership transfer" }],
        });
      }
      const toPersonId = registerRecipient(
        entry.toPersonId,
        `ownershipTransfer.serviceIdentities.${i}.toPersonId`,
      );
      serviceIdentities.set(siId, { toPersonId, path: siPath });
    }
  }

  const uniqueRecipientIds = [...recipientPaths.keys()].sort((a, b) => {
    const diff = BigInt(a) - BigInt(b);
    return diff < 0n ? -1 : diff > 0n ? 1 : 0;
  });

  if (
    defaultToPersonId === undefined &&
    systems.size === 0 &&
    entitlements.size === 0 &&
    serviceIdentities.size === 0 &&
    uniqueRecipientIds.length === 0
  ) {
    return undefined;
  }

  return {
    defaultToPersonId,
    systems,
    entitlements,
    serviceIdentities,
    uniqueRecipientIds,
    recipientPaths,
  };
}

export async function lockPersonAndRecipients(
  trx: Transaction<DB>,
  targetPersonId: string,
  uniqueRecipientIds: readonly string[],
) {
  const targetBig = BigInt(targetPersonId);
  const beforeIds = uniqueRecipientIds.filter((id) => BigInt(id) < targetBig);
  const afterIds = uniqueRecipientIds.filter((id) => BigInt(id) > targetBig);

  const lockedRecipients = new Map<string, LockedRecipientRow>();

  if (beforeIds.length > 0) {
    const rows = await trx
      .selectFrom("person")
      .select(["id", "login", "full_name", "kind", "status", "merged_into"])
      .where("id", "in", beforeIds)
      .orderBy("id", "asc")
      .forKeyShare()
      .execute();
    for (const row of rows) {
      lockedRecipients.set(row.id, row);
    }
  }

  // FOR UPDATE conflicts with FOR KEY SHARE on recipients, preventing concurrent offboarding
  // or merging of a recipient during ownership handoff while preserving ascending ID lock order.
  const person = await trx
    .selectFrom("person")
    .selectAll()
    .where("id", "=", targetPersonId)
    .forUpdate()
    .executeTakeFirst();

  if (afterIds.length > 0) {
    const rows = await trx
      .selectFrom("person")
      .select(["id", "login", "full_name", "kind", "status", "merged_into"])
      .where("id", "in", afterIds)
      .orderBy("id", "asc")
      .forKeyShare()
      .execute();
    for (const row of rows) {
      lockedRecipients.set(row.id, row);
    }
  }

  return { person, lockedRecipients };
}

function assertServiceIdentityOwnerEligible(row: LockedRecipientRow, path: string): void {
  if (row.kind !== "employee" && row.kind !== "guest") {
    throw new AppError("validation", "Service identity owner must be an active employee or guest", {
      issues: [{ path, message: `Person ${row.login} cannot own a service identity` }],
    });
  }
}

function assertValidTransferRecipients(
  transfer: NormalizedOwnershipTransfer,
  lockedRecipients: ReadonlyMap<string, LockedRecipientRow>,
): void {
  for (const recipientId of transfer.uniqueRecipientIds) {
    const row = lockedRecipients.get(recipientId);
    const path = transfer.recipientPaths.get(recipientId) ?? "ownershipTransfer";
    if (!row) {
      throw new AppError("validation", "Ownership transfer recipient not found", {
        issues: [{ path, message: `Person ${recipientId} not found` }],
      });
    }
    if (row.merged_into !== null) {
      throw new AppError("conflict", "Ownership transfer recipient has been merged", {
        reason: "person_merged",
        personId: Number(row.id),
      });
    }
    if (row.status === "disabled") {
      throw new AppError("conflict", "Ownership transfer recipient is disabled", {
        reason: "person_disabled",
        personId: Number(row.id),
      });
    }
    if (row.status !== "active") {
      throw new AppError("validation", "Ownership transfer recipient must be active", {
        issues: [{ path, message: `Person ${row.login} is not active` }],
      });
    }
  }
}

export function normalizeJustification(raw: string): string {
  if (raw.includes("\0")) {
    throw new AppError("validation", "Justification contains invalid characters", {
      issues: [{ path: "justification", message: "Must not contain NUL bytes" }],
    });
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new AppError("validation", "Justification is required", {
      issues: [{ path: "justification", message: "Justification is required" }],
    });
  }
  return trimmed;
}

function resolveAccountManagement(
  systemCode: string,
  connectorSchemas: ConnectorSchemaMap,
): "managed" | "unmanaged" | "missing_schema" {
  const schema = Object.hasOwn(connectorSchemas, systemCode)
    ? connectorSchemas[systemCode]
    : undefined;
  if (!schema) {
    return "missing_schema";
  }
  return schema.capabilities.includes("disableAccount") ? "managed" : "unmanaged";
}

function recordOffboardingDurationMetric(
  durationSeconds: number,
  callback?: (durationSeconds: number) => void,
): void {
  try {
    getMeter()
      .createHistogram("offboarding_to_revoked_duration_seconds", {
        description: "Duration in seconds from offboarding start to all access revoked",
        unit: "s",
        advice: {
          explicitBucketBoundaries: OFFBOARDING_DURATION_BUCKETS_SECONDS,
        },
      })
      .record(durationSeconds);
  } catch {
    // Metrics failure must not affect the committed use case.
  }
  callback?.(durationSeconds);
}

async function loadRequestDisableTaskHistory(
  db: DopuskDatabase | Transaction<DB>,
  scope: OffboardingScope,
): Promise<{
  latestBySystem: Map<string, DisableTask>;
  allBySystem: Map<string, DisableTask[]>;
}> {
  const matching = (await loadOffboardingDisableTasks(db, scope)).reverse();

  const allBySystem = new Map<string, DisableTask[]>();
  for (const row of matching) {
    const list = allBySystem.get(row.system_id) ?? [];
    list.push(row);
    allBySystem.set(row.system_id, list);
  }

  return {
    latestBySystem: selectLatestTasksByKey(matching, (row) => row.system_id),
    allBySystem,
  };
}

async function loadRequestDisableTasks(
  db: DopuskDatabase | Transaction<DB>,
  request: { id: string; beneficiary_id: string; created_at: Date },
): Promise<Map<string, DisableTask>> {
  const scope = await loadOffboardingScope(db, request);
  return (await loadRequestDisableTaskHistory(db, scope)).latestBySystem;
}

async function loadLatestSyncTasksForGrants(
  db: DopuskDatabase | Transaction<DB>,
  grantIds: readonly string[],
): Promise<Map<string, { id: string; status: string; result: Json | null }>> {
  if (grantIds.length === 0) {
    return new Map();
  }
  const rows = await db
    .selectFrom("outbox_task")
    .select(["id", "grant_id", "status", "result"])
    .where("operation", "=", "sync_grant")
    .where("grant_id", "in", [...grantIds])
    .orderBy("id", "desc")
    .execute();

  const valid = rows.filter(
    (row): row is { id: string; grant_id: string; status: string; result: Json | null } =>
      row.grant_id !== null,
  );
  return selectLatestTasksByKey(valid, (row) => row.grant_id);
}

export async function recalculateOffboardingStatus(
  trx: Transaction<DB>,
  personId: string,
  now: Date,
  options: OffboardingRecalculateOptions = {},
): Promise<RequestStatus | undefined> {
  const person = await trx
    .selectFrom("person")
    .select(["id", "full_name", "status"])
    .where("id", "=", personId)
    .executeTakeFirst();
  if (person?.status !== "disabled") {
    return undefined;
  }

  const request = await trx
    .selectFrom("request")
    .select(["id", "status", "created_at", "closed_at", "archived_at"])
    .where("beneficiary_id", "=", personId)
    .where("kind", "=", "offboarding")
    .orderBy("created_at", "desc")
    .orderBy("id", "desc")
    .limit(1)
    .forUpdate()
    .executeTakeFirst();

  if (!request) {
    return undefined;
  }

  const [revokingGrants, disableTaskBySystem] = await Promise.all([
    trx
      .selectFrom("access_grant")
      .select(["id"])
      .where("person_id", "=", personId)
      .where("status", "=", "revoking")
      .execute(),
    loadRequestDisableTasks(trx, { ...request, beneficiary_id: personId }),
  ]);

  const syncTasksByGrant = await loadLatestSyncTasksForGrants(
    trx,
    revokingGrants.map((g) => g.id),
  );

  let queuedCount = 0;
  let failedCount = 0;

  for (const task of disableTaskBySystem.values()) {
    if (task.status === "done") {
      continue;
    }
    if (task.status === "failed") {
      failedCount += 1;
    } else {
      queuedCount += 1;
    }
  }

  for (const grant of revokingGrants) {
    const task = syncTasksByGrant.get(grant.id);
    if (task?.status === "failed") {
      failedCount += 1;
    } else {
      queuedCount += 1;
    }
  }

  const nextStatus: RequestStatus =
    queuedCount > 0 ? "in_progress" : failedCount > 0 ? "failed" : "completed";
  const nextClosedAt =
    nextStatus === "completed"
      ? request.status === "completed"
        ? (request.closed_at ?? now)
        : now
      : null;

  const clearArchive = nextStatus !== "completed" && request.archived_at !== null;
  if (
    request.status !== nextStatus ||
    (request.closed_at?.getTime() ?? null) !== (nextClosedAt?.getTime() ?? null) ||
    clearArchive
  ) {
    await trx
      .updateTable("request")
      .set({
        status: nextStatus,
        closed_at: nextClosedAt,
        ...(nextStatus !== "completed" ? { archived_at: null } : {}),
      })
      .where("id", "=", request.id)
      .execute();
  }

  if (request.status !== nextStatus && (nextStatus === "completed" || nextStatus === "failed")) {
    const revokedRow = await trx
      .selectFrom("access_grant")
      .select((eb) => eb.fn.count<string>("id").as("cnt"))
      .where("person_id", "=", personId)
      .where("status", "=", "revoked")
      .where("revoke_reason", "=", "offboarding")
      .where("revoked_at", ">=", request.created_at)
      .executeTakeFirstOrThrow();
    const revokedCount = Number(revokedRow.cnt);

    if (options.notify) {
      await options.notify(trx, {
        event: "offboarding.completed",
        dedupeKey: `offboarding.completed:${request.id}:${nextStatus}`,
        payload: {
          personId: Number(person.id),
          personName: person.full_name,
          completedAt: now.toISOString(),
          revokedCount,
          failedCount,
        },
      });
    }

    if (nextStatus === "completed") {
      const durationSeconds = Math.max(0, (now.getTime() - request.created_at.getTime()) / 1000);
      recordOffboardingDurationMetric(durationSeconds, options.onOffboardingDuration);
    }
  }

  return nextStatus;
}

export async function loadOffboardingProgress(
  db: DopuskDatabase | Transaction<DB>,
  personId: string,
): Promise<OffboardingProgress | undefined> {
  const person = await db
    .selectFrom("person")
    .select(["id", "status"])
    .where("id", "=", personId)
    .executeTakeFirst();
  if (person?.status !== "disabled") {
    return undefined;
  }

  const request = await db
    .selectFrom("request")
    .select(["id", "status", "created_at", "closed_at"])
    .where("beneficiary_id", "=", personId)
    .where("kind", "=", "offboarding")
    .orderBy("created_at", "desc")
    .orderBy("id", "desc")
    .limit(1)
    .executeTakeFirst();

  if (!request) {
    return undefined;
  }

  const scope = await loadOffboardingScope(db, { ...request, beneficiary_id: personId });
  const grantIds = await loadOffboardingGrantIds(db, scope, true);

  const [accountRows, disableTaskHistory, grantRows] = await Promise.all([
    db
      .selectFrom("external_account")
      .innerJoin("target_system", "target_system.id", "external_account.system_id")
      .select([
        "external_account.id as account_id",
        "external_account.system_id",
        "external_account.login",
        "external_account.disabled_at",
        "target_system.code as system_code",
        "target_system.name as system_name",
        "target_system.mark as system_mark",
        "target_system.icon_at as system_icon_at",
      ])
      .where("external_account.person_id", "=", personId)
      .orderBy("target_system.code", "asc")
      .orderBy("external_account.id", "asc")
      .execute(),
    loadRequestDisableTaskHistory(db, scope),
    grantIds.length === 0
      ? []
      : db
          .selectFrom("access_grant")
          .innerJoin("entitlement", "entitlement.id", "access_grant.entitlement_id")
          .innerJoin("target_system", "target_system.id", "entitlement.system_id")
          .select([
            "access_grant.id as grant_id",
            "access_grant.entitlement_id",
            "access_grant.status",
            "entitlement.name as entitlement_name",
            "target_system.code as system_code",
            "target_system.name as system_name",
            "target_system.mark as system_mark",
            "target_system.icon_at as system_icon_at",
          ])
          .where("access_grant.id", "in", grantIds)
          .orderBy("target_system.code", "asc")
          .orderBy("access_grant.id", "asc")
          .execute(),
  ]);

  const accounts: OffboardingProgress["accounts"] = [];
  for (const row of accountRows) {
    const task = disableTaskHistory.latestBySystem.get(row.system_id);
    if (!task && row.disabled_at === null) {
      continue;
    }
    const status: "queued" | "done" | "failed" = task
      ? task.status === "done"
        ? "done"
        : task.status === "failed"
          ? "failed"
          : "queued"
      : "done";

    const systemTasks = disableTaskHistory.allBySystem.get(row.system_id) ?? [];

    accounts.push({
      accountId: Number(row.account_id),
      system: toStepSystem(row),
      ...(row.login !== null ? { login: row.login } : {}),
      status,
      ...(status === "failed" ? { error: extractTaskErrorReason(task?.result ?? null) } : {}),
      ...accountStepResults(status, systemTasks, task?.result ?? null),
    });
  }

  const revokingGrantIds = grantRows
    .filter((row) => row.status === "revoking")
    .map((row) => row.grant_id);
  const syncTasksByGrant = await loadLatestSyncTasksForGrants(db, revokingGrantIds);

  const grants: OffboardingProgress["grants"] = grantRows.map((row) => {
    let status: "revoking" | "revoked" | "failed" = "revoking";
    let error: ConnectorErrorReason | undefined;

    if (row.status === "revoked") {
      status = "revoked";
    } else {
      const task = syncTasksByGrant.get(row.grant_id);
      if (task?.status === "failed") {
        status = "failed";
        error = extractTaskErrorReason(task.result);
      }
    }

    return {
      grantId: Number(row.grant_id),
      entitlementId: Number(row.entitlement_id),
      entitlementName: row.entitlement_name,
      system: toStepSystem(row),
      status,
      ...(error !== undefined ? { error } : {}),
    };
  });

  return {
    requestId: Number(request.id),
    status: request.status as RequestStatus,
    startedAt: request.created_at.toISOString(),
    ...(request.closed_at !== null ? { closedAt: request.closed_at.toISOString() } : {}),
    accounts,
    grants,
  };
}

async function assertPersonNotLastAdmin(
  trx: Transaction<DB>,
  personId: string,
  now: Date,
): Promise<{ authUserId: string; banned: boolean; banReason: string | null } | undefined> {
  const adminUsers = await trx
    .selectFrom("auth_user")
    .select(["id", "role", "banned", "ban_expires", "ban_reason", "person_id"])
    .where((eb) => eb.or([eb("role", "=", "admin"), eb("person_id", "=", personId)]))
    .orderBy("id", "asc")
    .forNoKeyUpdate()
    .execute();

  const targetUser = adminUsers.find((row) => row.person_id === personId);
  if (!targetUser) {
    return undefined;
  }

  if (targetUser.role === "admin") {
    const otherAdmins = adminUsers.filter(
      (row) => row.role === "admin" && row.id !== targetUser.id,
    );
    if (otherAdmins.length === 0) {
      throw new AppError("conflict", "Cannot offboard the last admin", { reason: "last_admin" });
    }

    const otherPersonIds = otherAdmins
      .map((row) => row.person_id)
      .filter((id): id is string => id !== null);
    const disabledPersonIds = new Set<string>();
    if (otherPersonIds.length > 0) {
      const otherPeople = await trx
        .selectFrom("person")
        .select(["id", "status"])
        .where("id", "in", otherPersonIds)
        .execute();
      for (const other of otherPeople) {
        if (other.status === "disabled") {
          disabledPersonIds.add(other.id);
        }
      }
    }

    const hasAnotherActiveAdmin = otherAdmins.some(
      (row) =>
        !isUserBanned(row.banned, row.ban_expires, now) &&
        (row.person_id === null || !disabledPersonIds.has(row.person_id)),
    );
    if (!hasAnotherActiveAdmin) {
      throw new AppError("conflict", "Cannot offboard the last admin", { reason: "last_admin" });
    }
  }

  return {
    authUserId: targetUser.id,
    banned: targetUser.banned,
    banReason: targetUser.ban_reason,
  };
}

// Failed grants are locked with the open ones, so an admin retry that would make one pending
// again either commits first and is revoked here or waits and finds it closed. A failed grant
// may have reached the system with the answer lost, so it is revoked like an open one, but only
// on the re-check: by then the person's requests are locked and no approval can add a grant of
// the same access. One grant per access may be open, so the newest failed grant of an access
// without an open grant is the one revoked; any other failed grant of an access being revoked is
// closed locally with its sources, so none outlives the person's packages.
async function revokeOpenGrantsInTrx(
  trx: Transaction<DB>,
  personId: string,
  requestId: string,
  requestedBy: number,
  outbox: OutboxService,
  pass: "first" | "recheck",
  now: Date,
): Promise<{ revokingGrantIds: number[]; closedGrantIds: string[] }> {
  const lockedGrants = await trx
    .selectFrom("access_grant")
    .select(["id", "entitlement_id", "status", "expires_at"])
    .where("person_id", "=", personId)
    .where("status", "in", ["pending", "active", "failed"])
    .orderBy("id", "asc")
    .forUpdate()
    .execute();

  const openGrants = lockedGrants.filter((g) => g.status !== "failed");
  const closedGrantIds: string[] = [];
  if (pass === "recheck") {
    const revoking = await trx
      .selectFrom("access_grant")
      .select("entitlement_id")
      .where("person_id", "=", personId)
      .where("status", "=", "revoking")
      .execute();
    const openEntitlements = new Set([...revoking, ...openGrants].map((g) => g.entitlement_id));
    for (const grant of [...lockedGrants].reverse()) {
      if (grant.status !== "failed") {
        continue;
      }
      if (openEntitlements.has(grant.entitlement_id)) {
        closedGrantIds.push(grant.id);
      } else {
        openEntitlements.add(grant.entitlement_id);
        openGrants.push(grant);
      }
    }
  }

  if (closedGrantIds.length > 0) {
    await trx
      .updateTable("access_grant")
      .set({ status: "revoked", revoked_at: now, revoke_reason: "offboarding" })
      .where("id", "in", closedGrantIds)
      .execute();
    await releaseLiveSources(trx, closedGrantIds, "offboarding", now);
    for (const grantId of closedGrantIds) {
      await revokeGrantDevices(trx, grantId, now);
    }
  }

  if (openGrants.length === 0) {
    return { revokingGrantIds: [], closedGrantIds };
  }

  const revokedIds = openGrants.map((g) => g.id);
  await trx
    .updateTable("access_grant")
    .set({ status: "revoking", revoke_reason: "offboarding" })
    .where("id", "in", revokedIds)
    .execute();
  await releaseLiveSources(trx, revokedIds, "offboarding", now);

  const revokingGrantIds: number[] = [];
  for (const grant of openGrants) {
    await outbox.enqueue(trx, {
      operation: "sync_grant",
      grantId: grant.id,
      grantStatus: "revoking",
      expiresAt: grant.expires_at,
      payload: { requestId: Number(requestId) },
      requestedBy,
    });
    revokingGrantIds.push(Number(grant.id));
  }
  return { revokingGrantIds, closedGrantIds };
}

export interface OffboardingTarget {
  readonly person: Selectable<Person>;
  readonly lockedRecipients: ReadonlyMap<string, LockedRecipientRow>;
  readonly targetAuthUser:
    | { authUserId: string; banned: boolean; banReason: string | null }
    | undefined;
}

// Locks the person and the handoff recipients in id order and checks everything that must hold
// for the offboarding to run: the person is active and not the last admin, every successor is an
// active person, and the person owns what the handoff names.
export async function lockAndValidateOffboardingTarget(
  trx: Transaction<DB>,
  targetPersonId: string,
  ownershipTransfer: NormalizedOwnershipTransfer | undefined,
  now: Date,
): Promise<OffboardingTarget> {
  const locked = await lockPersonAndRecipients(
    trx,
    targetPersonId,
    ownershipTransfer?.uniqueRecipientIds ?? [],
  );
  return validateLockedOffboardingTarget(trx, locked, ownershipTransfer, now);
}

export async function validateLockedOffboardingTarget(
  trx: Transaction<DB>,
  { person, lockedRecipients }: Awaited<ReturnType<typeof lockPersonAndRecipients>>,
  ownershipTransfer: NormalizedOwnershipTransfer | undefined,
  now: Date,
): Promise<OffboardingTarget> {
  if (!person) {
    throw new AppError("not_found", "Person not found");
  }

  if (person.status === "disabled") {
    throw new AppError("conflict", "Person is already offboarded", {
      reason: "person_disabled",
    });
  }

  const targetAuthUser = await assertPersonNotLastAdmin(trx, person.id, now);

  if (ownershipTransfer) {
    await validateOwnershipTransfer(trx, person, ownershipTransfer, lockedRecipients);
  }

  return { person, lockedRecipients, targetAuthUser };
}

// Every successor must be an active person and the person must own what the handoff names. Reads
// only, so a preview runs it on unlocked rows and an offboarding on the rows it has locked.
export async function validateOwnershipTransfer(
  trx: DopuskDatabase | Transaction<DB>,
  person: Pick<Selectable<Person>, "id" | "kind">,
  ownershipTransfer: NormalizedOwnershipTransfer,
  lockedRecipients: ReadonlyMap<string, LockedRecipientRow>,
): Promise<void> {
  assertValidTransferRecipients(ownershipTransfer, lockedRecipients);

  if (ownershipTransfer.systems.size > 0) {
    const ownedSystems = await trx
      .selectFrom("system_owner")
      .innerJoin("target_system", "target_system.id", "system_owner.system_id")
      .select("target_system.code")
      .where("system_owner.person_id", "=", person.id)
      .execute();
    const ownedSystemCodes = new Set(ownedSystems.map((s) => s.code));
    for (const [systemCode, entry] of ownershipTransfer.systems) {
      if (!ownedSystemCodes.has(systemCode)) {
        throw new AppError("validation", "System is not owned by the offboarded person", {
          issues: [{ path: entry.path, message: `Person does not own system ${systemCode}` }],
        });
      }
    }
  }

  if (ownershipTransfer.entitlements.size > 0) {
    const ownedEntitlements = await trx
      .selectFrom("entitlement_owner")
      .select("entitlement_id")
      .where("person_id", "=", person.id)
      .execute();
    const ownedEntitlementIds = new Set(ownedEntitlements.map((e) => e.entitlement_id));
    for (const [entitlementId, entry] of ownershipTransfer.entitlements) {
      if (!ownedEntitlementIds.has(entitlementId)) {
        throw new AppError(
          "validation",
          "Entitlement is not directly owned by the offboarded person",
          {
            issues: [
              {
                path: entry.path,
                message: `Person does not directly own entitlement ${entitlementId}`,
              },
            ],
          },
        );
      }
    }
  }

  if (
    ownershipTransfer.serviceIdentities.size > 0 ||
    ownershipTransfer.defaultToPersonId !== undefined
  ) {
    const ownedServiceIdentities =
      person.kind === "service"
        ? []
        : await trx
            .selectFrom("person")
            .select("id")
            .where("kind", "=", "service")
            .where("owner_id", "=", person.id)
            .where("status", "!=", "disabled")
            .where("merged_into", "is", null)
            .execute();
    const ownedSiIds = new Set(ownedServiceIdentities.map((s) => s.id));
    for (const [siId, entry] of ownershipTransfer.serviceIdentities) {
      if (!ownedSiIds.has(siId)) {
        throw new AppError(
          "validation",
          "Service identity is not actively owned by the offboarded person",
          {
            issues: [
              {
                path: entry.path,
                message: `Person does not actively own service identity ${siId}`,
              },
            ],
          },
        );
      }
      const recipient = lockedRecipients.get(entry.toPersonId);
      if (recipient) {
        assertServiceIdentityOwnerEligible(
          recipient,
          entry.path.replace(/\.personId$/, ".toPersonId"),
        );
      }
    }
    if (
      ownershipTransfer.defaultToPersonId !== undefined &&
      ownedServiceIdentities.some((s) => !ownershipTransfer.serviceIdentities.has(s.id))
    ) {
      const defaultRecipient = lockedRecipients.get(ownershipTransfer.defaultToPersonId);
      if (defaultRecipient) {
        assertServiceIdentityOwnerEligible(defaultRecipient, "ownershipTransfer.defaultToPersonId");
      }
    }
  }
}

export async function findOpenOffboardingPlanId(
  trx: Transaction<DB>,
  personId: string,
): Promise<string | undefined> {
  const open = await trx
    .selectFrom("offboarding_plan")
    .select("id")
    .where("person_id", "=", personId)
    .where("status", "in", ["pending_approval", "scheduled"])
    .executeTakeFirst();
  return open?.id;
}

// Locks the active service identities the person owns in ascending ID order, after the owner lock
// and before any audit insert, so concurrent retirements or offboardings serialize cleanly.
export async function lockOwnedServiceIdentities(
  trx: Transaction<DB>,
  owner: Pick<Selectable<Person>, "id" | "kind">,
): Promise<Selectable<Person>[]> {
  if (owner.kind === "service") {
    return [];
  }
  return trx
    .selectFrom("person")
    .selectAll()
    .where("kind", "=", "service")
    .where("owner_id", "=", owner.id)
    .where("status", "!=", "disabled")
    .where("merged_into", "is", null)
    .orderBy("id", "asc")
    .forUpdate()
    .execute();
}

export interface OffboardingRun {
  readonly request: Selectable<Request>;
  readonly receipt: AuditReceipt;
  readonly unconfiguredAccountSystemCodes: readonly string[];
}

// The offboarding itself, in the caller's transaction: disables the person, closes their open
// access, queues the account steps and hands ownership over. `planId` marks a run that completes
// an offboarding plan, which the caller updates in the same transaction.
export async function runOffboarding(
  trx: Transaction<DB>,
  record: AuditRecorder,
  input: {
    target: OffboardingTarget;
    authorPersonId: number;
    justification: string;
    ownershipTransfer: NormalizedOwnershipTransfer | undefined;
    now: Date;
    planId?: string;
    auditDetails?: Readonly<Record<string, unknown>>;
  },
  options: OffboardOptions,
): Promise<OffboardingRun> {
  const { person, lockedRecipients, targetAuthUser } = input.target;
  const { ownershipTransfer, justification, now } = input;
  const admin = { personId: input.authorPersonId };
  const attemptUnconfigured = new Set<string>();

  const ownedServiceIdentities = await lockOwnedServiceIdentities(trx, person);

  if (ownershipTransfer && ownershipTransfer.serviceIdentities.size > 0) {
    const ownedSiIds = new Set(ownedServiceIdentities.map((s) => s.id));
    for (const [siId, entry] of ownershipTransfer.serviceIdentities) {
      if (!ownedSiIds.has(siId)) {
        throw new AppError(
          "validation",
          "Service identity is not actively owned by the offboarded person",
          {
            issues: [
              {
                path: entry.path,
                message: `Person does not actively own service identity ${siId}`,
              },
            ],
          },
        );
      }
    }
  }

  await trx
    .updateTable("person")
    .set({ status: "disabled", disabled_at: now })
    .where("id", "=", person.id)
    .execute();

  let sessionsRevoked = 0;
  if (targetAuthUser) {
    await trx
      .updateTable("auth_user")
      .set({
        banned: true,
        ban_reason: "Offboarded",
        ban_expires: null,
        updated_at: now,
      })
      .where("id", "=", targetAuthUser.authUserId)
      .execute();

    const deletedSessions = await trx
      .deleteFrom("auth_session")
      .where("user_id", "=", targetAuthUser.authUserId)
      .returning("id")
      .execute();
    sessionsRevoked = deletedSessions.length;
  }

  const offboardingRequest = await trx
    .insertInto("request")
    .values({
      kind: "offboarding",
      author_id: String(admin.personId),
      beneficiary_id: person.id,
      justification,
      status: "in_progress",
      created_at: now,
    })
    .returningAll()
    .executeTakeFirstOrThrow();

  // The person's packages end here; revoking their grants below releases the package sources.
  const revokedBundleGrants = await revokeBundleGrantsForOffboarding(trx, person.id, now);

  // Lock open grants before locking requests so in-flight sync_grant can finish recalculateRequestStatuses without deadlocking.
  const { revokingGrantIds: initialRevokingGrantIds } = await revokeOpenGrantsInTrx(
    trx,
    person.id,
    offboardingRequest.id,
    admin.personId,
    options.outbox,
    "first",
    now,
  );
  // Expiry and sync_grant also lock grants before closing orders.
  await closePasswordOrdersForPerson(trx, person.id, now);

  const personRequests = await trx
    .selectFrom("request")
    .select(["id"])
    .where("beneficiary_id", "=", person.id)
    .where("id", "!=", offboardingRequest.id)
    .orderBy("id", "asc")
    .forUpdate()
    .execute();

  const cancelledItems: Array<{ id: string; requestId: string; entitlementName: string }> = [];
  if (personRequests.length > 0) {
    const pendingItems = await trx
      .selectFrom("request_item")
      .select(["id", "request_id", "entitlement_id"])
      .where(
        "request_id",
        "in",
        personRequests.map((r) => r.id),
      )
      .where("status", "=", "pending")
      .orderBy("id", "asc")
      .forUpdate()
      .execute();

    if (pendingItems.length > 0) {
      const entRows = await trx
        .selectFrom("entitlement")
        .select(["id", "name"])
        .where("id", "in", [...new Set(pendingItems.map((i) => i.entitlement_id))])
        .execute();
      const nameByEntId = new Map(entRows.map((e) => [e.id, e.name]));

      await trx
        .updateTable("request_item")
        .set({ status: "cancelled", cancel_reason: "offboarding" })
        .where(
          "id",
          "in",
          pendingItems.map((i) => i.id),
        )
        .execute();

      await recalculateRequestStatuses(
        trx,
        pendingItems.map((i) => i.request_id),
        now,
      );

      for (const item of pendingItems) {
        const entitlementName = nameByEntId.get(item.entitlement_id) ?? "";
        cancelledItems.push({
          id: item.id,
          requestId: item.request_id,
          entitlementName,
        });
        await record({
          action: AUDIT_ACTION.REQUEST_ITEM_CANCELLED,
          objectType: AUDIT_OBJECT_TYPE.REQUEST_ITEM,
          objectId: Number(item.id),
          details: {
            requestId: Number(item.request_id),
            entitlementName,
            reason: "offboarding",
          },
        });
      }
    }
  }

  // Re-check after locking requests to catch grants created by a concurrent approval between steps.
  const { revokingGrantIds: racedRevokingGrantIds, closedGrantIds } = await revokeOpenGrantsInTrx(
    trx,
    person.id,
    offboardingRequest.id,
    admin.personId,
    options.outbox,
    "recheck",
    now,
  );
  const revokingGrantIds = [...initialRevokingGrantIds, ...racedRevokingGrantIds];
  for (const bundleGrant of revokedBundleGrants) {
    await record({
      action: AUDIT_ACTION.BUNDLE_GRANT_REVOKED,
      objectType: AUDIT_OBJECT_TYPE.BUNDLE_GRANT,
      objectId: Number(bundleGrant.id),
      details: {
        bundleId: Number(bundleGrant.bundle_id),
        bundleCode: bundleGrant.bundle_code,
        bundleName: bundleGrant.bundle_name,
        personId: Number(bundleGrant.person_id),
        reason: "offboarding",
        requestId: Number(offboardingRequest.id),
      },
    });
  }
  // Revocations opened before this offboarding: it waits for them too, so its record names them.
  const alreadyRevokingGrantIds = (
    await trx
      .selectFrom("access_grant")
      .select("id")
      .where("person_id", "=", person.id)
      .where("status", "=", "revoking")
      .orderBy("id", "asc")
      .execute()
  )
    .map((grant) => Number(grant.id))
    .filter((id) => !revokingGrantIds.includes(id));
  await cancelUndeliveredItems(
    trx,
    [...revokingGrantIds.map(String), ...closedGrantIds],
    "offboarding",
    { now, record },
  );

  // Every account gets a step, `disabled_at` set or not: a reactivated person's account keeps the mark
  // until `enable_account` succeeds, and the disable task judges it. A task still queued from an
  // earlier offboarding is not queued twice but returned, so this offboarding waits for it.
  const accounts = await trx
    .selectFrom("external_account")
    .select(["id", "system_id", "external_id", "disabled_at"])
    .where("person_id", "=", person.id)
    .orderBy("id", "asc")
    .forUpdate()
    .execute();

  const disableAccountTaskIds: number[] = [];
  if (accounts.length > 0) {
    const systems = await trx
      .selectFrom("target_system")
      .select(["id", "code"])
      .where("id", "in", [...new Set(accounts.map((a) => a.system_id))])
      .execute();
    const systemById = new Map(systems.map((s) => [s.id, s]));

    for (const account of accounts) {
      const system = systemById.get(account.system_id);
      if (!system) {
        continue;
      }
      const management = resolveAccountManagement(system.code, options.connectorSchemas);
      if (management === "missing_schema") {
        attemptUnconfigured.add(system.code);
        continue;
      }
      if (management === "unmanaged") {
        continue;
      }
      const task = await options.outbox.enqueue(trx, {
        operation: "disable_account",
        personId: person.id,
        systemId: account.system_id,
        priority: DISABLE_ACCOUNT_PRIORITY,
        payload: { requestId: Number(offboardingRequest.id) },
        requestedBy: admin.personId,
      });
      disableAccountTaskIds.push(Number(task.id));
    }
  }

  const removedDirect = await trx
    .deleteFrom("entitlement_owner")
    .where("person_id", "=", person.id)
    .returning("entitlement_id")
    .execute();
  const removedSystem = await trx
    .deleteFrom("system_owner")
    .where("person_id", "=", person.id)
    .returning("system_id")
    .execute();

  const transferredSystemOwnerships: TransferredSystemOwnershipAudit[] = [];
  const transferredEntitlementOwnerships: TransferredEntitlementOwnershipAudit[] = [];

  if (ownershipTransfer) {
    const removedSystemIds = removedSystem.map((r) => r.system_id);
    const removedSystemRows =
      removedSystemIds.length > 0
        ? await trx
            .selectFrom("target_system")
            .select(["id", "code", "name"])
            .where("id", "in", removedSystemIds)
            .orderBy("code", "asc")
            .orderBy("id", "asc")
            .execute()
        : [];

    const removedSystemCodes = new Set(removedSystemRows.map((s) => s.code));
    for (const [systemCode, entry] of ownershipTransfer.systems) {
      if (!removedSystemCodes.has(systemCode)) {
        throw new AppError("validation", "System is not owned by the offboarded person", {
          issues: [{ path: entry.path, message: `Person does not own system ${systemCode}` }],
        });
      }
    }

    const systemOwnerInserts: Array<{ system_id: string; person_id: string }> = [];
    for (const sys of removedSystemRows) {
      const toPersonId =
        ownershipTransfer.systems.get(sys.code)?.toPersonId ?? ownershipTransfer.defaultToPersonId;
      if (!toPersonId) {
        continue;
      }
      const recipient = lockedRecipients.get(toPersonId);
      if (!recipient) {
        continue;
      }
      systemOwnerInserts.push({ system_id: sys.id, person_id: recipient.id });
      transferredSystemOwnerships.push({
        systemId: Number(sys.id),
        systemCode: sys.code,
        systemName: sys.name,
        toPersonId: Number(recipient.id),
        toPersonLogin: recipient.login,
        toPersonName: recipient.full_name,
      });
    }

    if (systemOwnerInserts.length > 0) {
      await trx
        .insertInto("system_owner")
        .values(systemOwnerInserts)
        .onConflict((oc) => oc.doNothing())
        .execute();
    }

    const removedEntIds = removedDirect.map((r) => r.entitlement_id);
    const removedEntRows =
      removedEntIds.length > 0
        ? await trx
            .selectFrom("entitlement")
            .innerJoin("target_system", "target_system.id", "entitlement.system_id")
            .select([
              "entitlement.id",
              "entitlement.code",
              "entitlement.name",
              "target_system.code as system_code",
            ])
            .where("entitlement.id", "in", removedEntIds)
            .orderBy("entitlement.id", "asc")
            .execute()
        : [];

    const removedEntIdSet = new Set(removedEntRows.map((e) => e.id));
    for (const [entitlementId, entry] of ownershipTransfer.entitlements) {
      if (!removedEntIdSet.has(entitlementId)) {
        throw new AppError(
          "validation",
          "Entitlement is not directly owned by the offboarded person",
          {
            issues: [
              {
                path: entry.path,
                message: `Person does not directly own entitlement ${entitlementId}`,
              },
            ],
          },
        );
      }
    }

    const entitlementOwnerInserts: Array<{ entitlement_id: string; person_id: string }> = [];
    for (const ent of removedEntRows) {
      const toPersonId =
        ownershipTransfer.entitlements.get(ent.id)?.toPersonId ??
        ownershipTransfer.defaultToPersonId;
      if (!toPersonId) {
        continue;
      }
      const recipient = lockedRecipients.get(toPersonId);
      if (!recipient) {
        continue;
      }
      entitlementOwnerInserts.push({ entitlement_id: ent.id, person_id: recipient.id });
      transferredEntitlementOwnerships.push({
        entitlementId: Number(ent.id),
        entitlementCode: ent.code,
        entitlementName: ent.name,
        systemCode: ent.system_code,
        toPersonId: Number(recipient.id),
        toPersonLogin: recipient.login,
        toPersonName: recipient.full_name,
      });
    }

    if (entitlementOwnerInserts.length > 0) {
      await trx
        .insertInto("entitlement_owner")
        .values(entitlementOwnerInserts)
        .onConflict((oc) => oc.doNothing())
        .execute();
    }
  }

  const transferredServiceIdentities: TransferredServiceIdentityAudit[] = [];
  const retiredServiceIdentityIds: number[] = [];
  for (const si of ownedServiceIdentities) {
    const explicit = ownershipTransfer?.serviceIdentities.get(si.id);
    const toPersonId = explicit?.toPersonId ?? ownershipTransfer?.defaultToPersonId;
    if (toPersonId !== undefined) {
      const recipient = lockedRecipients.get(toPersonId);
      if (!recipient) {
        continue;
      }
      assertServiceIdentityOwnerEligible(
        recipient,
        explicit
          ? explicit.path.replace(/\.personId$/, ".toPersonId")
          : "ownershipTransfer.defaultToPersonId",
      );
      await trx
        .updateTable("person")
        .set({ owner_id: recipient.id })
        .where("id", "=", si.id)
        .execute();
      await record({
        action: AUDIT_ACTION.SERVICE_IDENTITY_OWNER_CHANGED,
        objectType: AUDIT_OBJECT_TYPE.PERSON,
        objectId: Number(si.id),
        details: {
          personId: Number(si.id),
          personLogin: si.login,
          personName: si.full_name,
          source: "offboarding",
          before: { ownerId: Number(person.id) },
          after: { ownerId: Number(recipient.id) },
        },
      });
      transferredServiceIdentities.push({
        personId: Number(si.id),
        personLogin: si.login,
        personName: si.full_name,
        toPersonId: Number(recipient.id),
        toPersonLogin: recipient.login,
        toPersonName: recipient.full_name,
      });
    } else {
      const siTarget = await validateLockedOffboardingTarget(
        trx,
        { person: si, lockedRecipients: new Map() },
        undefined,
        now,
      );
      const siRun = await runOffboarding(
        trx,
        record,
        {
          target: siTarget,
          authorPersonId: admin.personId,
          justification,
          ownershipTransfer: undefined,
          now,
        },
        options,
      );
      for (const code of siRun.unconfiguredAccountSystemCodes) {
        attemptUnconfigured.add(code);
      }
      await record({
        action: AUDIT_ACTION.SERVICE_IDENTITY_RETIRED,
        objectType: AUDIT_OBJECT_TYPE.PERSON,
        objectId: Number(si.id),
        details: {
          personId: Number(si.id),
          personLogin: si.login,
          personName: si.full_name,
          ownerId: Number(person.id),
          requestId: Number(siRun.request.id),
          comment: justification,
        },
      });
      retiredServiceIdentityIds.push(Number(si.id));
    }
  }

  const candidateEntIds = new Set(removedDirect.map((r) => r.entitlement_id));
  if (removedSystem.length > 0) {
    const systemEnts = await trx
      .selectFrom("entitlement")
      .select("id")
      .where(
        "system_id",
        "in",
        removedSystem.map((r) => r.system_id),
      )
      .execute();
    for (const ent of systemEnts) {
      candidateEntIds.add(ent.id);
    }
  }

  let ownerlessEntitlementIds: number[] = [];
  if (candidateEntIds.size > 0) {
    const ownerlessRows = await trx
      .selectFrom("entitlement")
      .select("id")
      .where("id", "in", [...candidateEntIds])
      .where((eb) =>
        eb.and([
          eb.not(
            eb.exists(
              eb
                .selectFrom("entitlement_owner")
                .select("entitlement_owner.person_id")
                .whereRef("entitlement_owner.entitlement_id", "=", "entitlement.id"),
            ),
          ),
          eb.not(
            eb.exists(
              eb
                .selectFrom("system_owner")
                .select("system_owner.person_id")
                .whereRef("system_owner.system_id", "=", "entitlement.system_id"),
            ),
          ),
        ]),
      )
      .orderBy("id", "asc")
      .execute();
    ownerlessEntitlementIds = ownerlessRows.map((r) => Number(r.id));
  }

  // A direct item ownership removed without a successor makes the item follow its system owners;
  // the audit event names those items so the fallback is explicit.
  let systemOwnerFallbackEntitlementIds: number[] = [];
  if (removedDirect.length > 0) {
    const fallbackRows = await trx
      .selectFrom("entitlement")
      .select("id")
      .where(
        "id",
        "in",
        removedDirect.map((r) => r.entitlement_id),
      )
      .where((eb) =>
        eb.and([
          eb.not(
            eb.exists(
              eb
                .selectFrom("entitlement_owner")
                .select("entitlement_owner.person_id")
                .whereRef("entitlement_owner.entitlement_id", "=", "entitlement.id"),
            ),
          ),
          eb.exists(
            eb
              .selectFrom("system_owner")
              .select("system_owner.person_id")
              .whereRef("system_owner.system_id", "=", "entitlement.system_id"),
          ),
        ]),
      )
      .orderBy("id", "asc")
      .execute();
    systemOwnerFallbackEntitlementIds = fallbackRows.map((r) => Number(r.id));
  }

  let finalStatus: RequestStatus = "in_progress";
  let finalClosedAt: Date | null = null;
  if (disableAccountTaskIds.length === 0 && revokingGrantIds.length === 0) {
    finalStatus =
      (await recalculateOffboardingStatus(trx, person.id, now, {
        notify: options.notify,
        onOffboardingDuration: options.onOffboardingDuration,
      })) ?? "completed";
    finalClosedAt = finalStatus === "completed" ? now : null;
  }

  const unconfiguredList = [...attemptUnconfigured].sort();
  const receipt = await record({
    action: AUDIT_ACTION.PERSON_OFFBOARDED,
    objectType: AUDIT_OBJECT_TYPE.PERSON,
    objectId: Number(person.id),
    details: {
      personId: Number(person.id),
      personLogin: person.login,
      personName: person.full_name,
      requestId: Number(offboardingRequest.id),
      ...(input.planId !== undefined ? { planId: Number(input.planId) } : {}),
      ...input.auditDetails,
      reason: "offboarding",
      comment: justification,
      userBlocked: targetAuthUser !== undefined,
      sessionsRevoked,
      cancelledItemIds: cancelledItems.map((i) => Number(i.id)),
      revokedGrantIds: revokingGrantIds,
      ...(alreadyRevokingGrantIds.length > 0 ? { alreadyRevokingGrantIds } : {}),
      disableAccountTaskIds,
      removedEntitlementOwnershipIds: removedDirect.map((r) => Number(r.entitlement_id)),
      removedSystemOwnershipIds: removedSystem.map((r) => Number(r.system_id)),
      ownerlessEntitlementIds,
      ...(systemOwnerFallbackEntitlementIds.length > 0
        ? { systemOwnerFallbackEntitlementIds }
        : {}),
      ...(transferredSystemOwnerships.length > 0 ? { transferredSystemOwnerships } : {}),
      ...(transferredEntitlementOwnerships.length > 0 ? { transferredEntitlementOwnerships } : {}),
      ...(transferredServiceIdentities.length > 0 ? { transferredServiceIdentities } : {}),
      ...(retiredServiceIdentityIds.length > 0 ? { retiredServiceIdentityIds } : {}),
      ...(unconfiguredList.length > 0 ? { unconfiguredAccountSystemCodes: unconfiguredList } : {}),
    },
  });
  return {
    request: { ...offboardingRequest, status: finalStatus, closed_at: finalClosedAt },
    receipt,
    unconfiguredAccountSystemCodes: [...attemptUnconfigured].sort(),
  };
}

export async function offboardPerson(
  db: DopuskDatabase,
  actor: Actor | null,
  personId: number,
  body: OffboardBody,
  options: OffboardOptions,
): Promise<RequestDetail> {
  const admin = requireAdmin(actor);
  const targetPersonId = normalizePersonId(personId);
  const justification = normalizeJustification(body.justification);

  if (Number(targetPersonId) === admin.personId) {
    throw new AppError("forbidden", "Cannot offboard yourself", { reason: "own_account" });
  }

  const ownershipTransfer = normalizeOwnershipTransfer(body.ownershipTransfer, targetPersonId);

  const clock = options.clock ?? systemClock;
  let unconfiguredAccountSystemCodes: readonly string[] = [];

  const detail = await withDeadlockRetry(async () => {
    const now = clock.now();

    const out = await auditedTransaction(
      db,
      {
        actor: admin,
        clock,
        correlationId: options.correlationId,
        logger: options.logger,
        secretValues: options.secretValues,
      },
      async ({ trx, audit: record }) => {
        const target = await lockAndValidateOffboardingTarget(
          trx,
          targetPersonId,
          ownershipTransfer,
          now,
        );
        if ((await findOpenOffboardingPlanId(trx, target.person.id)) !== undefined) {
          throw new AppError("conflict", "An offboarding of this person is already open", {
            reason: "offboarding_already_open",
          });
        }

        const run = await runOffboarding(
          trx,
          record,
          { target, authorPersonId: admin.personId, justification, ownershipTransfer, now },
          options,
        );
        const built = await buildRequestDetail(trx, run.request, {
          personId: admin.personId,
          isAdmin: true,
        });

        return {
          result: { built, unconfigured: run.unconfiguredAccountSystemCodes },
          audit: run.receipt,
        };
      },
    );

    unconfiguredAccountSystemCodes = out.unconfigured;
    return out.built;
  });

  warnUnconfiguredAccountSystems(targetPersonId, unconfiguredAccountSystemCodes);
  return detail;
}

export function warnUnconfiguredAccountSystems(
  personId: string,
  systemCodes: readonly string[],
): void {
  if (systemCodes.length === 0) {
    return;
  }
  try {
    getAppLogger("offboarding").warn("offboarding.missing_connector_schema", {
      personId: Number(personId),
      systemCodes,
    });
  } catch {
    // Logging failure must not affect the committed use case.
  }
}

export async function retryOffboarding(
  db: DopuskDatabase,
  actor: Actor | null,
  personId: number,
  options: OffboardOptions,
): Promise<OffboardRetryResponse> {
  const admin = requireAdmin(actor);
  return retryOffboardingSteps(db, admin, normalizePersonId(personId), options);
}

function notRetryable(message: string): AppError {
  return new AppError("conflict", message, { reason: "not_retryable" });
}

// The retry of one request card: refused, with nothing queued or recorded, unless that request is
// still the running offboarding of the person and has a step to queue again.
export async function retryRequestOffboarding(
  db: DopuskDatabase,
  actor: Actor | null,
  requestId: number,
  options: OffboardOptions,
): Promise<OffboardRetryResponse> {
  const admin = requireAdmin(actor);
  const targetRequestId = normalizePositiveId(requestId, "id", "request ID");
  const request = await db
    .selectFrom("request")
    .select(["kind", "beneficiary_id"])
    .where("id", "=", targetRequestId)
    .executeTakeFirst();
  if (!request) {
    throw new AppError("not_found", "Request not found");
  }
  if (request.kind !== "offboarding") {
    throw notRetryable("Request is not an offboarding");
  }
  return retryOffboardingSteps(db, admin, request.beneficiary_id, options, targetRequestId);
}

async function retryOffboardingSteps(
  db: DopuskDatabase,
  admin: ReturnType<typeof requireAdmin>,
  targetPersonId: string,
  options: OffboardOptions,
  requestId?: string,
): Promise<OffboardRetryResponse> {
  const clock = options.clock ?? systemClock;

  return withDeadlockRetry(async () => {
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
        const person = await trx
          .selectFrom("person")
          .select(["id", "login", "full_name", "status"])
          .where("id", "=", targetPersonId)
          .forUpdate()
          .executeTakeFirst();

        if (!person) {
          throw new AppError("not_found", "Person not found");
        }
        if (person.status !== "disabled") {
          throw new AppError("conflict", "Person is not offboarded", { reason: "not_offboarded" });
        }

        // Read request ID first without FOR UPDATE so revokingGrants lock before request, matching sync_grant.onFailure.
        const request = await trx
          .selectFrom("request")
          .select(["id", "status", "created_at", "closed_at"])
          .where("beneficiary_id", "=", person.id)
          .where("kind", "=", "offboarding")
          .orderBy("created_at", "desc")
          .orderBy("id", "desc")
          .limit(1)
          .executeTakeFirst();

        if (!request) {
          throw new AppError("not_found", "Offboarding request not found");
        }
        if (requestId !== undefined && request.id !== requestId) {
          throw notRetryable("A newer offboarding of this person exists");
        }

        const tasks: number[] = [];

        const [revokingGrants, accounts, disableTasksBySystem] = await Promise.all([
          trx
            .selectFrom("access_grant")
            .select(["id", "expires_at"])
            .where("person_id", "=", person.id)
            .where("status", "=", "revoking")
            .orderBy("id", "asc")
            .forUpdate()
            .execute(),
          trx
            .selectFrom("external_account")
            .select(["id", "system_id", "disabled_at"])
            .where("person_id", "=", person.id)
            .orderBy("id", "asc")
            .forUpdate()
            .execute(),
          loadRequestDisableTasks(trx, { ...request, beneficiary_id: person.id }),
        ]);

        for (const account of accounts) {
          const latest = disableTasksBySystem.get(account.system_id);
          if (latest?.status === "failed") {
            const enqueued = await options.outbox.enqueue(trx, {
              operation: "disable_account",
              personId: person.id,
              systemId: account.system_id,
              priority: DISABLE_ACCOUNT_PRIORITY,
              payload: { requestId: Number(request.id) },
              requestedBy: admin.personId,
            });
            tasks.push(Number(enqueued.id));
          }
        }

        const syncTasksByGrant = await loadLatestSyncTasksForGrants(
          trx,
          revokingGrants.map((g) => g.id),
        );
        for (const grant of revokingGrants) {
          const latest = syncTasksByGrant.get(grant.id);
          if (!latest || latest.status === "failed") {
            const enqueued = await options.outbox.enqueue(trx, {
              operation: "sync_grant",
              grantId: grant.id,
              grantStatus: "revoking",
              expiresAt: grant.expires_at,
              payload: { requestId: Number(request.id) },
              requestedBy: admin.personId,
            });
            tasks.push(Number(enqueued.id));
          }
        }

        if (requestId !== undefined && tasks.length === 0) {
          throw notRetryable("The offboarding has no failed step");
        }

        await recalculateOffboardingStatus(trx, person.id, now, {
          notify: options.notify,
          onOffboardingDuration: options.onOffboardingDuration,
        });

        const receipt = await record({
          action: AUDIT_ACTION.PERSON_OFFBOARDED,
          objectType: AUDIT_OBJECT_TYPE.PERSON,
          objectId: Number(person.id),
          details: {
            personId: Number(person.id),
            personLogin: person.login,
            personName: person.full_name,
            requestId: Number(request.id),
            retry: true,
            taskIds: tasks,
          },
        });

        return { result: { tasks }, audit: receipt };
      },
    );
  });
}
