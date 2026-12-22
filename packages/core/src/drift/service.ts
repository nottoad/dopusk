import { type AppConfig, normalizeEmail, systemClock } from "@dopusk/config";
import {
  KEYCLOAK_CONNECTOR_TYPE,
  keycloakDirectRolesSchema,
} from "@dopusk/connector-keycloak/schema";
import type { ConnectorSchemaMap } from "@dopusk/connector-kit";
import type {
  AdminSettings,
  DriftAcceptResponse,
  DriftEnforceAccountResponse,
  ExternalAccount,
  LinkExternalAccountBody,
  TaskAccepted,
} from "@dopusk/contract";
import type { DB, DopuskDatabase, Entitlement, Json } from "@dopusk/db";
import { type Selectable, sql, type Transaction } from "kysely";
import type { Actor } from "../actor";
import { AUDIT_ACTION, AUDIT_OBJECT_TYPE, type AuditLogger, auditedTransaction } from "../audit";
import { requireAdmin } from "../auth";
import { externalObject } from "../catalog/external-ref";
import { catalogAccessLevels } from "../catalog/levels";
import { toTerm } from "../catalog/service";
import { isExcludedImportAccount } from "../catalog-import";
import type { Clock } from "../clock";
import { findSystemConnection, getConnectorSchema } from "../connector-schemas";
import { AppError } from "../errors";
import { setExternalAccountPerson } from "../external-accounts/set-person";
import { lockPersonSystemAccess } from "../external-accounts/snapshot-presence";
import { hasActiveTargetClaim, lockExternalAccountTarget } from "../external-accounts/target-claim";
import { insertDirectSource } from "../grants/sources";
import { type OutboxService, type OutboxTaskRecord, outboxIdempotencyKey } from "../outbox";
import {
  type ActiveAdminProtection,
  loadActiveAdminProtection,
  matchesAccountIdentifierSet,
  normalizeAccountIdentifiers,
  parseDriftDetails,
} from "../reconcile";
import { getSettings } from "../settings";
import { acceptLevelMismatch } from "./accept-level";
import { requireDriftAdmin } from "./access";
import {
  extractSnapshotEmail,
  isAccountDisabledState,
  loadDriftItemById,
  toSystemRef,
} from "./read";

export type DriftNotifierEvent =
  | {
      event: "drift.accepted";
      dedupeKey: string;
      payload: {
        resource: string;
        personName: string;
        actorName: string;
        acceptedAt: string;
      };
    }
  | {
      event: "account.linked";
      dedupeKey: string;
      payload: {
        personId: number;
        personName: string;
        actorName: string;
        accountLogin: string;
        systemName: string;
        occurredAt: string;
      };
    };

export type DriftNotifier = (trx: Transaction<DB>, event: DriftNotifierEvent) => Promise<unknown>;

export interface DriftAcceptOptions {
  config: AppConfig;
  clock?: Clock;
  correlationId?: string;
  logger?: AuditLogger;
  secretValues?: readonly string[];
  notify?: DriftNotifier;
}

export interface DriftEnforceOptions {
  config: AppConfig;
  outbox: OutboxService;
  schemas?: ConnectorSchemaMap;
  clock?: Clock;
  correlationId?: string;
  logger?: AuditLogger;
  secretValues?: readonly string[];
}

export interface DriftLinkOptions {
  clock?: Clock;
  correlationId?: string;
  logger?: AuditLogger;
  secretValues?: readonly string[];
  notify?: DriftNotifier;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_PG_BIGINT = 9_223_372_036_854_775_807n;
const MAX_DRIFT_LOCK_ATTEMPTS = 10;

class RetryDriftWithPersonError extends Error {
  readonly personId: string;

  constructor(personId: string) {
    super("Retry drift operation after pre-locking linked person");
    this.personId = personId;
  }
}

function normalizePositiveId(id: number, path: string): string {
  if (!Number.isSafeInteger(id) || id <= 0 || BigInt(id) > MAX_PG_BIGINT) {
    throw new AppError("validation", `Invalid ${path}`, {
      issues: [{ path, message: "Expected a positive integer" }],
    });
  }
  return String(id);
}

function resolveDefaultExpiresAt(
  entitlement: Pick<
    Selectable<Entitlement>,
    "term_policy" | "default_term_days" | "max_term_days" | "approval_class"
  >,
  settings: AdminSettings,
  now: Date,
): Date | null {
  const term = toTerm(entitlement, settings);
  if (term.perpetual) {
    return null;
  }
  const days = term.defaultDays ?? term.maxDays;
  return days !== undefined ? new Date(now.getTime() + days * DAY_MS) : null;
}

async function loadActorName(
  trx: Transaction<DB>,
  personId: number,
  fallback: string,
): Promise<string> {
  const row = await trx
    .selectFrom("person")
    .select("full_name")
    .where("id", "=", String(personId))
    .executeTakeFirst();
  return row?.full_name ?? fallback;
}

// Separation of duties extends to ownership. The read takes no lock: callers that change state
// lock the subject before drift_event and external_account, so ownership cannot change until they
// commit, and the others refuse a linked account either way.
async function isSelfOrOwnedServiceIdentity(
  trx: Transaction<DB>,
  subjectPersonId: string | null,
  actorPersonId: number,
): Promise<boolean> {
  if (subjectPersonId === null) {
    return false;
  }
  if (Number(subjectPersonId) === actorPersonId) {
    return true;
  }
  const row = await trx
    .selectFrom("person")
    .select("owner_id")
    .where("id", "=", subjectPersonId)
    .executeTakeFirst();
  return row?.owner_id === String(actorPersonId);
}

// An enforce task references the administrator in requested_by, so that row is locked together with
// the subject's, in id order, as an ownership transfer locks them.
async function lockEnforcePeople(
  trx: Transaction<DB>,
  adminPersonId: number,
  subjectPersonId: string | null,
  subjectLock: "share" | "no_key_update",
) {
  const lockAdmin = () =>
    trx
      .selectFrom("person")
      .select("id")
      .where("id", "=", String(adminPersonId))
      .forKeyShare()
      .execute();
  if (subjectPersonId === null) {
    await lockAdmin();
    return undefined;
  }
  if (adminPersonId < Number(subjectPersonId)) {
    await lockAdmin();
  }
  const subject = await trx
    .selectFrom("person")
    .select(["id", "status", "email"])
    .where("id", "=", subjectPersonId)
    .$call((query) => (subjectLock === "share" ? query.forShare() : query.forNoKeyUpdate()))
    .executeTakeFirst();
  if (adminPersonId > Number(subjectPersonId)) {
    await lockAdmin();
  }
  return subject;
}

function isSnapshotAccountFlag(
  attrs: Json | null | undefined,
  flag: "bot" | "tokenAccount",
): boolean {
  return (
    attrs !== null &&
    attrs !== undefined &&
    typeof attrs === "object" &&
    !Array.isArray(attrs) &&
    (attrs as Record<string, unknown>)[flag] === true
  );
}

export interface DriftAccountProtectionInput {
  account: { external_id: string; login: string | null };
  snapshotAttrs?: Json | null;
  snapshotEmail?: string;
  protectedAccounts?: readonly string[];
  connection?: Readonly<Record<string, unknown>>;
}

export function isDriftAccountProtected(input: DriftAccountProtectionInput): boolean {
  if (
    isSnapshotAccountFlag(input.snapshotAttrs, "tokenAccount") ||
    isSnapshotAccountFlag(input.snapshotAttrs, "bot")
  ) {
    return true;
  }
  const snapshotEmail = input.snapshotEmail ?? extractSnapshotEmail(input.snapshotAttrs);
  const protectedSet = normalizeAccountIdentifiers(input.protectedAccounts ?? []);
  return (
    matchesAccountIdentifierSet(input.account, snapshotEmail, protectedSet) ||
    isExcludedImportAccount(input.connection, input.account)
  );
}

async function assertNotProtectedAccountForEnforce(
  trx: Transaction<DB>,
  input: {
    systemId: string;
    targetAccount: { external_id: string; login: string | null } | undefined;
    protectedAccounts: readonly string[];
    connection?: Readonly<Record<string, unknown>>;
    extraEmails?: readonly string[];
  },
): Promise<void> {
  if (!input.targetAccount) return;
  const snapshotObj = await trx
    .selectFrom("external_object")
    .select("attrs")
    .where("system_id", "=", input.systemId)
    .where("kind", "=", "account")
    .where("parent_external_id", "=", "")
    .where("external_id", "=", input.targetAccount.external_id)
    .executeTakeFirst();
  const isProtectedForEmail = (snapshotEmail?: string): boolean =>
    isDriftAccountProtected({
      account: input.targetAccount as { external_id: string; login: string | null },
      snapshotAttrs: snapshotObj?.attrs,
      snapshotEmail,
      protectedAccounts: input.protectedAccounts,
      connection: input.connection,
    });
  const extraProtected = (input.extraEmails ?? []).some((email) => isProtectedForEmail(email));
  if (isProtectedForEmail() || extraProtected) {
    throw new AppError("conflict", "Protected accounts cannot be modified", {
      reason: "protected_account",
    });
  }
}

async function assertNotProtectedDirectRoleAccount(
  trx: Transaction<DB>,
  input: {
    systemId: string;
    account: { external_id: string; login: string | null; person_id: string | null };
    connection?: Readonly<Record<string, unknown>>;
    protectedAccounts?: readonly string[];
    activeAdmins: ActiveAdminProtection;
    personEmail?: string;
  },
): Promise<void> {
  if (
    input.account.person_id !== null &&
    input.activeAdmins.adminPersonIds.has(input.account.person_id)
  ) {
    throw new AppError("conflict", "Protected accounts cannot be modified", {
      reason: "protected_account",
    });
  }
  const configuredProtected = Array.isArray(input.connection?.protectedAccounts)
    ? input.connection.protectedAccounts.filter(
        (value): value is string => typeof value === "string" && value.trim().length > 0,
      )
    : [];
  await assertNotProtectedAccountForEnforce(trx, {
    systemId: input.systemId,
    targetAccount: input.account,
    protectedAccounts: [
      ...(input.protectedAccounts ?? []),
      ...configuredProtected,
      ...input.activeAdmins.adminEmails,
    ],
    connection: input.connection,
    ...(input.personEmail !== undefined ? { extraEmails: [input.personEmail] } : {}),
  });
}

async function acceptDriftAttempt(
  db: DopuskDatabase,
  admin: ReturnType<typeof requireDriftAdmin>,
  id: string,
  options: DriftAcceptOptions,
  forceLockPersonId: string | null,
): Promise<DriftAcceptResponse> {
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
    async ({ trx, audit: record, clock: trxClock }) => {
      const now = trxClock.now();
      const previewDrift = await trx
        .selectFrom("drift_event")
        .select(["external_account_id", "grant_id"])
        .where("id", "=", id)
        .executeTakeFirst();
      let candidatePersonId = forceLockPersonId;
      if (candidatePersonId === null) {
        if (previewDrift?.external_account_id != null) {
          const previewAccount = await trx
            .selectFrom("external_account")
            .select("person_id")
            .where("id", "=", previewDrift.external_account_id)
            .executeTakeFirst();
          candidatePersonId = previewAccount?.person_id ?? null;
        } else if (previewDrift?.grant_id != null) {
          const previewGrant = await trx
            .selectFrom("access_grant")
            .select("person_id")
            .where("id", "=", previewDrift.grant_id)
            .executeTakeFirst();
          candidatePersonId = previewGrant?.person_id ?? null;
        }
      }

      // Lock person before drift_event and external_account to match snapshot and member import.
      const lockedPerson =
        candidatePersonId !== null
          ? await trx
              .selectFrom("person")
              .select(["id", "login", "full_name", "status"])
              .where("id", "=", candidatePersonId)
              .forNoKeyUpdate()
              .executeTakeFirst()
          : undefined;

      // sync_grant and enforceDrift lock access_grant before drift_event; level-mismatch drift
      // follows the same order so a concurrent revoke or sync cannot deadlock with the accept.
      const grant =
        previewDrift?.grant_id != null
          ? await trx
              .selectFrom("access_grant")
              .select(["id", "person_id", "status", "level"])
              .where("id", "=", previewDrift.grant_id)
              .forUpdate()
              .executeTakeFirst()
          : undefined;
      if (grant !== undefined && grant.person_id !== candidatePersonId) {
        throw new RetryDriftWithPersonError(grant.person_id);
      }

      const drift = await trx
        .selectFrom("drift_event")
        .selectAll()
        .where("id", "=", id)
        .forUpdate()
        .executeTakeFirst();

      if (!drift) {
        throw new AppError("not_found", "Drift item not found");
      }

      const entitlement =
        drift.entitlement_id !== null
          ? await trx
              .selectFrom("entitlement")
              .selectAll()
              .where("id", "=", drift.entitlement_id)
              .forShare()
              .executeTakeFirstOrThrow()
          : undefined;

      const account =
        drift.external_account_id !== null
          ? await trx
              .selectFrom("external_account")
              .selectAll()
              .where("id", "=", drift.external_account_id)
              .forUpdate()
              .executeTakeFirst()
          : undefined;

      const subjectPersonId = account?.person_id ?? grant?.person_id ?? null;
      if (subjectPersonId !== null && subjectPersonId !== candidatePersonId) {
        throw new RetryDriftWithPersonError(subjectPersonId);
      }
      if (await isSelfOrOwnedServiceIdentity(trx, subjectPersonId, admin.personId)) {
        throw new AppError("forbidden", "Cannot accept drift on your own account", {
          reason: "own_account",
        });
      }

      if (drift.resolved_at !== null) {
        throw new AppError("conflict", "Drift item is already resolved", {
          reason: "already_resolved",
        });
      }
      if (drift.kind === "object") {
        throw new AppError("conflict", "Object drift cannot be accepted", {
          reason: "object_not_acceptable",
        });
      }
      if (drift.kind === "account") {
        throw new AppError("conflict", "Account state drift cannot be accepted", {
          reason: "account_not_acceptable",
        });
      }
      if (drift.kind === "direct_role") {
        throw new AppError("conflict", "Direct role drift cannot be accepted", {
          reason: "direct_role_not_acceptable",
        });
      }
      const levelMismatch =
        drift.kind === "missing" ? parseDriftDetails(drift.details).level : undefined;
      if (levelMismatch !== undefined && grant !== undefined && entitlement) {
        if (!lockedPerson) {
          throw new AppError("not_found", "Person not found");
        }
        return acceptLevelMismatch({
          trx,
          record,
          config: options.config,
          adminPersonId: admin.personId,
          now,
          drift,
          level: levelMismatch,
          grant,
          entitlement,
          person: lockedPerson,
        });
      }
      if (drift.kind !== "extra" || !entitlement) {
        throw new AppError("conflict", "Missing access drift cannot be accepted", {
          reason: "missing_not_acceptable",
        });
      }
      if (!account || account.person_id === null) {
        throw new AppError(
          "conflict",
          "Link the external account to a person before accepting drift",
          { reason: "account_missing" },
        );
      }

      const person = lockedPerson;
      if (!person) {
        throw new AppError("not_found", "Person not found");
      }
      if (person.status === "disabled") {
        throw new AppError("conflict", "Cannot accept drift for a disabled person", {
          reason: "person_disabled",
        });
      }

      const [settings, system] = await Promise.all([
        getSettings(trx),
        trx
          .selectFrom("target_system")
          .select(["code", "name", "connector_type"])
          .where("id", "=", entitlement.system_id)
          .executeTakeFirstOrThrow(),
      ]);

      const connection = findSystemConnection(
        options.config.systems,
        system.code,
        system.connector_type,
      );
      const policy = catalogAccessLevels(
        system.connector_type,
        entitlement.external_ref,
        connection,
      );
      const object = externalObject(entitlement.external_ref);
      let level: string | null = null;
      if (policy !== undefined && object !== null) {
        const membership = await trx
          .selectFrom("external_object")
          .select(sql<string | null>`attrs ->> 'level'`.as("level"))
          .where("system_id", "=", entitlement.system_id)
          .where("kind", "=", "membership")
          .where("parent_external_id", "=", object)
          .where("external_id", "=", account.external_id)
          .executeTakeFirst();
        if (membership?.level == null || !policy.levels.includes(membership.level)) {
          throw new AppError("conflict", "Membership level is not allowed for this access", {
            reason: "level_not_allowed",
          });
        }
        level = membership.level;
      }

      const expiresAt = resolveDefaultExpiresAt(entitlement, settings, now);

      await lockPersonSystemAccess(trx, person.id, entitlement.system_id, {
        entitlementIds: [entitlement.id],
      });

      const insertedGrant = await trx
        .insertInto("access_grant")
        .values({
          person_id: person.id,
          entitlement_id: entitlement.id,
          request_item_id: null,
          origin: "import",
          status: "active",
          valid_from: now,
          expires_at: expiresAt,
          level,
        })
        .onConflict((oc) =>
          oc
            .columns(["person_id", "entitlement_id"])
            .where("status", "in", ["pending", "active", "revoking"])
            .doNothing(),
        )
        .returning("id")
        .executeTakeFirst();

      if (!insertedGrant) {
        throw new AppError("conflict", "An open grant already exists for this person and access", {
          reason: "open_grant_exists",
        });
      }
      await insertDirectSource(trx, {
        grantId: insertedGrant.id,
        requestItemId: null,
        level,
        expiresAt,
        createdAt: now,
      });

      await trx
        .updateTable("drift_event")
        .set({
          resolved_at: now,
          resolution: "accepted",
          last_error: null,
          ...(level !== null ? { details: JSON.stringify({ actualLevel: level }) } : {}),
        })
        .where("id", "=", drift.id)
        .execute();

      if (options.notify) {
        const actorName = await loadActorName(trx, admin.personId, admin.login);
        await options.notify(trx, {
          event: "drift.accepted",
          dedupeKey: `drift.accepted:${drift.id}`,
          payload: {
            resource: entitlement.name,
            personName: person.full_name,
            actorName,
            acceptedAt: now.toISOString(),
          },
        });
      }

      const receipt = await record({
        action: AUDIT_ACTION.DRIFT_RESOLVED,
        objectType: AUDIT_OBJECT_TYPE.DRIFT_EVENT,
        objectId: Number(drift.id),
        details: {
          reason: "accepted",
          grantId: Number(insertedGrant.id),
          entitlementId: Number(entitlement.id),
          entitlementCode: entitlement.code,
          entitlementName: entitlement.name,
          systemCode: system.code,
          systemName: system.name,
          personId: Number(person.id),
          personLogin: person.login,
          personName: person.full_name,
          accountId: Number(account.id),
          expiresAt: expiresAt !== null ? expiresAt.toISOString() : null,
          ...(level !== null ? { level } : {}),
        },
      });

      const updatedItem = await loadDriftItemById(trx, drift.id, admin.personId, options.config);
      if (!updatedItem) {
        throw new AppError("internal", "Accepted drift item could not be reloaded");
      }

      return {
        result: {
          drift: updatedItem,
          grantId: Number(insertedGrant.id),
        },
        audit: receipt,
      };
    },
  );
}

export async function acceptDrift(
  db: DopuskDatabase,
  actor: Actor | null,
  driftId: number,
  options: DriftAcceptOptions,
): Promise<DriftAcceptResponse> {
  const admin = requireDriftAdmin(actor);
  const id = normalizePositiveId(driftId, "id");
  let forceLockPersonId: string | null = null;

  for (let attempt = 1; attempt <= MAX_DRIFT_LOCK_ATTEMPTS; attempt += 1) {
    try {
      return await acceptDriftAttempt(db, admin, id, options, forceLockPersonId);
    } catch (error) {
      if (!(error instanceof RetryDriftWithPersonError)) {
        throw error;
      }
      if (attempt === MAX_DRIFT_LOCK_ATTEMPTS) {
        throw new AppError("conflict", "Drift accept exceeded lock retry limit");
      }
      forceLockPersonId = error.personId;
    }
  }

  throw new AppError("conflict", "Drift accept exceeded lock retry limit");
}

async function enqueueAndPromoteTask(
  trx: Transaction<DB>,
  adminPersonId: number,
  enqueueTask: () => Promise<OutboxTaskRecord>,
): Promise<OutboxTaskRecord> {
  let task = await enqueueTask();
  if (task.requestedBy === null) {
    const promoted = await trx
      .updateTable("outbox_task")
      .set({ requested_by: String(adminPersonId) })
      .where("id", "=", task.id)
      .where("status", "=", "queued")
      .where("requested_by", "is", null)
      .returning("requested_by")
      .executeTakeFirst();
    if (promoted) {
      task = { ...task, requestedBy: promoted.requested_by };
    } else {
      const current = await trx
        .selectFrom("outbox_task")
        .select(["status", "requested_by"])
        .where("id", "=", task.id)
        .executeTakeFirst();
      if (current?.status !== "queued") {
        task = await enqueueTask();
      } else {
        task = { ...task, requestedBy: current.requested_by };
      }
    }
  }
  return task;
}

async function enforceDriftAttempt(
  db: DopuskDatabase,
  admin: ReturnType<typeof requireDriftAdmin>,
  id: string,
  options: DriftEnforceOptions,
  forceLockPersonId: string | null,
): Promise<TaskAccepted> {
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
      const preview = await trx
        .selectFrom("drift_event")
        .leftJoin("external_account", "external_account.id", "drift_event.external_account_id")
        .leftJoin("access_grant", "access_grant.id", "drift_event.grant_id")
        .select([
          "drift_event.kind",
          "external_account.person_id as account_person_id",
          "access_grant.person_id as grant_person_id",
        ])
        .where("drift_event.id", "=", id)
        .executeTakeFirst();
      const candidatePersonId =
        forceLockPersonId ?? preview?.account_person_id ?? preview?.grant_person_id ?? null;

      // Follow canonical lock order: person -> entitlement -> access_grant -> drift_event -> external_account.
      // For account drift, FOR NO KEY UPDATE serializes against offboarding, member import, account
      // workers, and reconcile without blocking FK FOR KEY SHARE checks from non-identity
      // snapshots. Other kinds only need the subject's ownership to stay put.
      const lockedPerson = await lockEnforcePeople(
        trx,
        admin.personId,
        candidatePersonId,
        preview?.kind === "account" ? "no_key_update" : "share",
      );

      // Catalog deletion and apply_entitlement lock the entitlement before object drift.
      const objectEntitlement = await trx
        .selectFrom("entitlement")
        .innerJoin("drift_event", "drift_event.entitlement_id", "entitlement.id")
        .select([
          "entitlement.id",
          "entitlement.system_id",
          "entitlement.code",
          "entitlement.name",
          "entitlement.revision",
        ])
        .where("drift_event.id", "=", id)
        .where("drift_event.kind", "=", "object")
        .forShare("entitlement")
        .executeTakeFirst();

      // sync_grant locks access_grant before missing drift.
      const grant = await trx
        .selectFrom("access_grant")
        .innerJoin("drift_event", "drift_event.grant_id", "access_grant.id")
        .select([
          "access_grant.id",
          "access_grant.person_id",
          "access_grant.status",
          "access_grant.expires_at",
        ])
        .where("drift_event.id", "=", id)
        .forUpdate("access_grant")
        .executeTakeFirst();

      const drift = await trx
        .selectFrom("drift_event")
        .selectAll()
        .where("id", "=", id)
        .forUpdate()
        .executeTakeFirst();

      if (!drift) {
        throw new AppError("not_found", "Drift item not found");
      }

      const [account, entitlement] = await Promise.all([
        drift.external_account_id !== null
          ? trx
              .selectFrom("external_account")
              .select(["id", "system_id", "external_id", "login", "person_id"])
              .where("id", "=", drift.external_account_id)
              .forUpdate()
              .executeTakeFirst()
          : Promise.resolve(undefined),
        objectEntitlement ??
          (drift.entitlement_id !== null
            ? trx
                .selectFrom("entitlement")
                .select(["id", "system_id", "code", "name", "revision"])
                .where("id", "=", drift.entitlement_id)
                .executeTakeFirstOrThrow()
            : Promise.resolve(undefined)),
      ]);

      const subjectPersonId = account?.person_id ?? grant?.person_id ?? null;
      if (subjectPersonId !== null && subjectPersonId !== candidatePersonId) {
        throw new RetryDriftWithPersonError(subjectPersonId);
      }
      if (await isSelfOrOwnedServiceIdentity(trx, subjectPersonId, admin.personId)) {
        throw new AppError("forbidden", "Cannot enforce drift on your own account", {
          reason: "own_account",
        });
      }

      if (drift.resolved_at !== null) {
        throw new AppError("conflict", "Drift item is already resolved", {
          reason: "already_resolved",
        });
      }

      const systemId = entitlement?.system_id ?? account?.system_id;
      if (systemId === undefined) {
        throw new AppError("internal", "Drift item has no target system");
      }

      const system = await trx
        .selectFrom("target_system")
        .select(["id", "code", "name", "connector_type"])
        .where("id", "=", systemId)
        .executeTakeFirstOrThrow();

      const targetAccount =
        account ??
        (grant !== undefined
          ? await trx
              .selectFrom("external_account")
              .select(["id", "external_id", "login", "person_id"])
              .where("system_id", "=", system.id)
              .where("person_id", "=", grant.person_id)
              .executeTakeFirst()
          : undefined);

      let accountOperation: "enable_account" | "disable_account" | undefined;
      if (drift.kind === "object") {
        const schemas = options.schemas ?? {};
        const schema = Object.hasOwn(schemas, system.code) ? schemas[system.code] : undefined;
        if (!schema?.capabilities.includes("ensureEntitlement")) {
          throw new AppError("conflict", "The connector cannot apply catalog settings", {
            reason: "apply_not_supported",
          });
        }
      } else if (drift.kind === "account") {
        if (!account || account.person_id === null) {
          throw new AppError("conflict", "Drift item has no linked account", {
            reason: "no_external_account",
          });
        }
        const personRow = lockedPerson;
        if (!personRow) {
          throw new AppError("not_found", "Person not found");
        }
        const activeAdmins = await loadActiveAdminProtection(trx, clock.now(), {
          bootstrapAdmin: options.config.bootstrapAdmin,
        });
        if (activeAdmins.adminPersonIds.has(account.person_id)) {
          throw new AppError("conflict", "Protected accounts cannot be modified", {
            reason: "protected_account",
          });
        }
        const connection = findSystemConnection(
          options.config.systems,
          system.code,
          system.connector_type,
        );
        const schemas = options.schemas ?? {};
        const schema = Object.hasOwn(schemas, system.code)
          ? schemas[system.code]
          : getConnectorSchema(system.connector_type, connection);
        const configuredProtected = Array.isArray(connection?.protectedAccounts)
          ? connection.protectedAccounts.filter(
              (value): value is string => typeof value === "string" && value.trim().length > 0,
            )
          : [];
        const personEmail = personRow.email?.trim() || undefined;
        await assertNotProtectedAccountForEnforce(trx, {
          systemId: system.id,
          targetAccount: account,
          protectedAccounts: [
            ...(schema?.membershipProtectedAccounts ?? []),
            ...configuredProtected,
            ...activeAdmins.adminEmails,
          ],
          connection,
          ...(personEmail !== undefined ? { extraEmails: [personEmail] } : {}),
        });
        accountOperation = personRow.status !== "disabled" ? "enable_account" : "disable_account";
        const requiredCapability =
          accountOperation === "enable_account" ? "enableAccount" : "disableAccount";
        if (!schema?.capabilities.includes(requiredCapability)) {
          throw new AppError("conflict", "The system does not support this account action", {
            reason: "account_action_not_supported",
          });
        }
      } else if (drift.kind === "direct_role") {
        if (!account) {
          throw new AppError("conflict", "Drift item has no external account", {
            reason: "no_external_account",
          });
        }
        const connection = findSystemConnection(
          options.config.systems,
          system.code,
          system.connector_type,
        );
        const parsedDirectRoles =
          system.connector_type === KEYCLOAK_CONNECTOR_TYPE
            ? keycloakDirectRolesSchema.safeParse(connection?.directRoles)
            : undefined;
        if (
          system.connector_type !== KEYCLOAK_CONNECTOR_TYPE ||
          (parsedDirectRoles?.success && parsedDirectRoles.data.mode === "ignore")
        ) {
          throw new AppError("conflict", "Direct role drift enforcement is not supported", {
            reason: "account_action_not_supported",
          });
        }
        const [personRow, activeAdmins] = await Promise.all([
          account.person_id !== null
            ? trx
                .selectFrom("person")
                .select(["email"])
                .where("id", "=", account.person_id)
                .executeTakeFirst()
            : Promise.resolve(undefined),
          loadActiveAdminProtection(trx, clock.now(), {
            bootstrapAdmin: options.config.bootstrapAdmin,
          }),
        ]);
        const schemas = options.schemas ?? {};
        const schema = Object.hasOwn(schemas, system.code)
          ? schemas[system.code]
          : getConnectorSchema(system.connector_type, connection);
        const personEmail = personRow?.email?.trim() || undefined;
        await assertNotProtectedDirectRoleAccount(trx, {
          systemId: system.id,
          account,
          connection,
          protectedAccounts: schema?.membershipProtectedAccounts,
          activeAdmins,
          personEmail,
        });
      } else {
        const connection = findSystemConnection(
          options.config.systems,
          system.code,
          system.connector_type,
        );
        const schema = getConnectorSchema(system.connector_type, connection);
        await assertNotProtectedAccountForEnforce(trx, {
          systemId: system.id,
          targetAccount,
          protectedAccounts: schema?.membershipProtectedAccounts ?? [],
          connection,
        });

        if (drift.kind === "extra" && !account) {
          throw new AppError("conflict", "Drift item has no external account", {
            reason: "no_external_account",
          });
        }
      }

      if (drift.last_error !== null) {
        await trx
          .updateTable("drift_event")
          .set({ last_error: null })
          .where("id", "=", drift.id)
          .execute();
      }

      const enqueueTask = () => {
        if (drift.kind === "extra" || drift.kind === "direct_role") {
          return options.outbox.enqueue(trx, {
            operation: "resolve_drift",
            driftEventId: drift.id,
            requestedBy: admin.personId,
          });
        }
        if (drift.kind === "object") {
          if (!entitlement) {
            throw new AppError("internal", "Object drift item is missing entitlement");
          }
          return options.outbox.enqueue(trx, {
            operation: "apply_entitlement",
            entitlementId: entitlement.id,
            revision: entitlement.revision,
            requestedBy: admin.personId,
          });
        }
        if (drift.kind === "account") {
          if (!account || account.person_id === null || accountOperation === undefined) {
            throw new AppError("internal", "Account drift item is missing person");
          }
          const idempotencyKey =
            accountOperation === "disable_account"
              ? outboxIdempotencyKey.disableAccount(account.person_id, system.id, drift.id)
              : outboxIdempotencyKey.enableAccount(account.person_id, system.id, drift.id);
          return options.outbox.enqueue(trx, {
            operation: accountOperation,
            personId: account.person_id,
            systemId: system.id,
            idempotencyKey,
            payload: { driftEventId: Number(drift.id) },
            requestedBy: admin.personId,
          });
        }
        if (grant?.status !== "active") {
          throw new AppError("conflict", "Only missing drift for an active grant can be enforced", {
            reason: "grant_not_active",
          });
        }
        return options.outbox.enqueue(trx, {
          operation: "sync_grant",
          grantId: grant.id,
          grantStatus: "active",
          expiresAt: grant.expires_at,
          requestedBy: admin.personId,
        });
      };

      const task = await enqueueAndPromoteTask(trx, admin.personId, enqueueTask);

      const receipt = await record({
        action: AUDIT_ACTION.DRIFT_ENFORCE_ENQUEUED,
        objectType: AUDIT_OBJECT_TYPE.DRIFT_EVENT,
        objectId: Number(drift.id),
        details: {
          mode: "manual",
          operation: task.operation,
          taskId: Number(task.id),
          ...(entitlement
            ? {
                entitlementId: Number(entitlement.id),
                entitlementCode: entitlement.code,
                entitlementName: entitlement.name,
              }
            : {}),
          systemCode: system.code,
          systemName: system.name,
          ...(grant ? { grantId: Number(grant.id) } : {}),
          ...(targetAccount ? { accountId: Number(targetAccount.id) } : {}),
          ...(subjectPersonId !== null ? { personId: Number(subjectPersonId) } : {}),
        },
      });

      return {
        result: { taskId: Number(task.id) },
        audit: receipt,
      };
    },
  );
}

export async function enforceDrift(
  db: DopuskDatabase,
  actor: Actor | null,
  driftId: number,
  options: DriftEnforceOptions,
): Promise<TaskAccepted> {
  const admin = requireDriftAdmin(actor);
  const id = normalizePositiveId(driftId, "id");
  let forceLockPersonId: string | null = null;

  for (let attempt = 1; attempt <= MAX_DRIFT_LOCK_ATTEMPTS; attempt += 1) {
    try {
      return await enforceDriftAttempt(db, admin, id, options, forceLockPersonId);
    } catch (error) {
      if (!(error instanceof RetryDriftWithPersonError)) {
        throw error;
      }
      if (attempt === MAX_DRIFT_LOCK_ATTEMPTS) {
        throw new AppError("conflict", "Drift enforce exceeded lock retry limit");
      }
      forceLockPersonId = error.personId;
    }
  }

  throw new AppError("conflict", "Drift enforce exceeded lock retry limit");
}

async function enforceAccountDriftAttempt(
  db: DopuskDatabase,
  admin: ReturnType<typeof requireDriftAdmin>,
  id: string,
  options: DriftEnforceOptions,
): Promise<DriftEnforceAccountResponse> {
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
      const preview = await trx
        .selectFrom("external_account")
        .select("person_id")
        .where("id", "=", id)
        .executeTakeFirst();
      const candidatePersonId = preview?.person_id ?? null;
      await lockEnforcePeople(trx, admin.personId, candidatePersonId, "share");

      // Lock open extra and direct_role drift rows before external_account to match enforceDrift's lock order.
      const openDrifts = await trx
        .selectFrom("drift_event")
        .select(["id", "kind", "entitlement_id", "last_error"])
        .where("external_account_id", "=", id)
        .where("kind", "in", ["extra", "direct_role"])
        .where("resolved_at", "is", null)
        .orderBy("id", "asc")
        .forUpdate()
        .execute();

      const account = await trx
        .selectFrom("external_account")
        .select(["id", "system_id", "external_id", "login", "person_id"])
        .where("id", "=", id)
        .forUpdate()
        .executeTakeFirst();

      if (!account) {
        throw new AppError("not_found", "External account not found");
      }
      if (account.person_id !== null && account.person_id !== candidatePersonId) {
        throw new RetryDriftWithPersonError(account.person_id);
      }

      if (await isSelfOrOwnedServiceIdentity(trx, account.person_id, admin.personId)) {
        throw new AppError("forbidden", "Cannot enforce drift on your own account", {
          reason: "own_account",
        });
      }

      const system = await trx
        .selectFrom("target_system")
        .select(["id", "code", "name", "connector_type"])
        .where("id", "=", account.system_id)
        .executeTakeFirstOrThrow();

      const connection = findSystemConnection(
        options.config.systems,
        system.code,
        system.connector_type,
      );
      const schema = getConnectorSchema(system.connector_type, connection);
      await assertNotProtectedAccountForEnforce(trx, {
        systemId: system.id,
        targetAccount: account,
        protectedAccounts: schema?.membershipProtectedAccounts ?? [],
        connection,
      });

      const directRolesIgnored =
        system.connector_type === KEYCLOAK_CONNECTOR_TYPE &&
        keycloakDirectRolesSchema.safeParse(connection?.directRoles).data?.mode === "ignore";

      let systemOpenDrifts = openDrifts;
      if (openDrifts.length > 0) {
        const entIds = [
          ...new Set(
            openDrifts.map((row) => row.entitlement_id).filter((id): id is string => id !== null),
          ),
        ];
        const systemEnts =
          entIds.length > 0
            ? await trx
                .selectFrom("entitlement")
                .select("id")
                .where("id", "in", entIds)
                .where("system_id", "=", account.system_id)
                .execute()
            : [];
        const systemEntSet = new Set(systemEnts.map((row) => row.id));
        systemOpenDrifts = openDrifts.filter((row) =>
          row.kind === "direct_role"
            ? system.connector_type === KEYCLOAK_CONNECTOR_TYPE && !directRolesIgnored
            : row.entitlement_id !== null && systemEntSet.has(row.entitlement_id),
        );
      }

      if (systemOpenDrifts.some((row) => row.kind === "direct_role")) {
        const [personRow, activeAdmins] = await Promise.all([
          account.person_id !== null
            ? trx
                .selectFrom("person")
                .select(["email"])
                .where("id", "=", account.person_id)
                .executeTakeFirst()
            : Promise.resolve(undefined),
          loadActiveAdminProtection(trx, clock.now(), {
            bootstrapAdmin: options.config.bootstrapAdmin,
          }),
        ]);
        await assertNotProtectedDirectRoleAccount(trx, {
          systemId: system.id,
          account,
          connection,
          protectedAccounts: schema?.membershipProtectedAccounts,
          activeAdmins,
          personEmail: personRow?.email?.trim() || undefined,
        });
      }

      if (systemOpenDrifts.length === 0) {
        throw new AppError("conflict", "No open extra drift items for this account", {
          reason: "already_resolved",
        });
      }

      const erroredIds = systemOpenDrifts
        .filter((row) => row.last_error !== null)
        .map((row) => row.id);
      if (erroredIds.length > 0) {
        await trx
          .updateTable("drift_event")
          .set({ last_error: null })
          .where("id", "in", erroredIds)
          .execute();
      }

      const tasks: Array<{ driftId: number; taskId: number }> = [];
      for (const drift of systemOpenDrifts) {
        const task = await enqueueAndPromoteTask(trx, admin.personId, () =>
          options.outbox.enqueue(trx, {
            operation: "resolve_drift",
            driftEventId: drift.id,
            requestedBy: admin.personId,
          }),
        );
        tasks.push({ driftId: Number(drift.id), taskId: Number(task.id) });
      }

      const receipt = await record({
        action: AUDIT_ACTION.DRIFT_ENFORCE_ENQUEUED,
        objectType: AUDIT_OBJECT_TYPE.EXTERNAL_ACCOUNT,
        objectId: Number(account.id),
        details: {
          mode: "manual",
          scope: "account",
          operation: "resolve_drift",
          count: tasks.length,
          driftIds: tasks.map((t) => t.driftId),
          taskIds: tasks.map((t) => t.taskId),
          systemCode: system.code,
          systemName: system.name,
          accountId: Number(account.id),
          externalId: account.external_id,
          ...(account.login !== null ? { accountLogin: account.login } : {}),
          ...(account.person_id !== null ? { personId: Number(account.person_id) } : {}),
        },
      });

      return {
        result: { tasks },
        audit: receipt,
      };
    },
  );
}

export async function enforceAccountDrift(
  db: DopuskDatabase,
  actor: Actor | null,
  accountId: number,
  options: DriftEnforceOptions,
): Promise<DriftEnforceAccountResponse> {
  const admin = requireDriftAdmin(actor);
  const id = normalizePositiveId(accountId, "id");

  // Each attempt reads the current holder of the account again before locking.
  for (let attempt = 1; attempt <= MAX_DRIFT_LOCK_ATTEMPTS; attempt += 1) {
    try {
      return await enforceAccountDriftAttempt(db, admin, id, options);
    } catch (error) {
      if (!(error instanceof RetryDriftWithPersonError)) {
        throw error;
      }
    }
  }

  throw new AppError("conflict", "Drift enforce exceeded lock retry limit");
}

export async function removeDisabledUnlinkedAccountAccess(
  db: DopuskDatabase,
  actor: Actor | null,
  accountId: number,
  options: DriftEnforceOptions,
): Promise<TaskAccepted> {
  const admin = requireDriftAdmin(actor);
  const id = normalizePositiveId(accountId, "id");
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
      // Lock open extra and direct_role drift rows before external_account to match enforceDrift's lock order.
      const openDrifts = await trx
        .selectFrom("drift_event")
        .select(["id", "kind", "entitlement_id", "last_error"])
        .where("external_account_id", "=", id)
        .where("kind", "in", ["extra", "direct_role"])
        .where("resolved_at", "is", null)
        .orderBy("id", "asc")
        .forUpdate()
        .execute();

      const account = await trx
        .selectFrom("external_account")
        .select(["id", "system_id", "external_id", "login", "person_id", "disabled_at"])
        .where("id", "=", id)
        .forUpdate()
        .executeTakeFirst();

      if (!account) {
        throw new AppError("not_found", "External account not found");
      }

      if (account.person_id !== null) {
        if (await isSelfOrOwnedServiceIdentity(trx, account.person_id, admin.personId)) {
          throw new AppError("forbidden", "Cannot remove access on your own account", {
            reason: "own_account",
          });
        }
        throw new AppError("conflict", "External account is already linked to a person", {
          reason: "account_linked",
        });
      }

      const [system, snapshotObj, adminPerson, adminAuthUsers, activeAdmins] = await Promise.all([
        trx
          .selectFrom("target_system")
          .select(["id", "code", "name", "connector_type"])
          .where("id", "=", account.system_id)
          .executeTakeFirstOrThrow(),
        trx
          .selectFrom("external_object")
          .select(["attrs", "seen_at"])
          .where("system_id", "=", account.system_id)
          .where("kind", "=", "account")
          .where("parent_external_id", "=", "")
          .where("external_id", "=", account.external_id)
          .executeTakeFirst(),
        trx
          .selectFrom("person")
          .select(["login", "email"])
          .where("id", "=", String(admin.personId))
          .executeTakeFirst(),
        trx
          .selectFrom("auth_user")
          .select(["email"])
          .where("person_id", "=", String(admin.personId))
          .execute(),
        loadActiveAdminProtection(trx, clock.now(), {
          bootstrapAdmin: options.config.bootstrapAdmin,
        }),
      ]);

      const snapshotEmail = extractSnapshotEmail(snapshotObj?.attrs);
      const ownIdentifiers = normalizeAccountIdentifiers([
        admin.login,
        ...(adminPerson?.login ? [adminPerson.login] : []),
        ...(adminPerson?.email ? [adminPerson.email] : []),
        ...adminAuthUsers.map((row) => row.email),
      ]);
      if (matchesAccountIdentifierSet(account, snapshotEmail, ownIdentifiers)) {
        throw new AppError("forbidden", "Cannot remove access on your own account", {
          reason: "own_account",
        });
      }

      const connection = findSystemConnection(
        options.config.systems,
        system.code,
        system.connector_type,
      );
      const schemas = options.schemas ?? {};
      const schema = Object.hasOwn(schemas, system.code)
        ? schemas[system.code]
        : getConnectorSchema(system.connector_type, connection);
      const configuredProtected = Array.isArray(connection?.protectedAccounts)
        ? connection.protectedAccounts.filter(
            (value): value is string => typeof value === "string" && value.trim().length > 0,
          )
        : [];
      await assertNotProtectedAccountForEnforce(trx, {
        systemId: system.id,
        targetAccount: account,
        protectedAccounts: [
          ...(schema?.membershipProtectedAccounts ?? []),
          ...configuredProtected,
          ...activeAdmins.adminEmails,
        ],
        connection,
      });

      if (
        !isAccountDisabledState({
          connectorType: system.connector_type,
          disabledAt: account.disabled_at,
          snapshotAttrs: snapshotObj?.attrs,
          snapshotSeenAt: snapshotObj?.seen_at,
        })
      ) {
        throw new AppError("conflict", "External account is not disabled", {
          reason: "account_not_disabled",
        });
      }

      let systemOpenDrifts = openDrifts;
      if (openDrifts.length > 0) {
        const entIds = [
          ...new Set(
            openDrifts
              .map((row) => row.entitlement_id)
              .filter((eid): eid is string => eid !== null),
          ),
        ];
        const systemEnts =
          entIds.length > 0
            ? await trx
                .selectFrom("entitlement")
                .select("id")
                .where("id", "in", entIds)
                .where("system_id", "=", account.system_id)
                .execute()
            : [];
        const systemEntSet = new Set(systemEnts.map((row) => row.id));
        systemOpenDrifts = openDrifts.filter((row) =>
          row.kind === "direct_role"
            ? true
            : row.entitlement_id !== null && systemEntSet.has(row.entitlement_id),
        );
      }

      const erroredIds = systemOpenDrifts
        .filter((row) => row.last_error !== null)
        .map((row) => row.id);
      if (erroredIds.length > 0) {
        await trx
          .updateTable("drift_event")
          .set({ last_error: null })
          .where("id", "in", erroredIds)
          .execute();
      }

      const task = await enqueueAndPromoteTask(trx, admin.personId, () =>
        options.outbox.enqueue(trx, {
          operation: "remove_account_access",
          systemId: system.id,
          externalAccountId: account.id,
          requestedBy: admin.personId,
        }),
      );

      const driftIds = systemOpenDrifts.map((row) => Number(row.id));
      const receipt = await record({
        action: AUDIT_ACTION.DRIFT_ENFORCE_ENQUEUED,
        objectType: AUDIT_OBJECT_TYPE.EXTERNAL_ACCOUNT,
        objectId: Number(account.id),
        details: {
          mode: "manual",
          scope: "account_all_access",
          operation: task.operation,
          taskId: Number(task.id),
          systemCode: system.code,
          systemName: system.name,
          accountId: Number(account.id),
          externalId: account.external_id,
          ...(account.login !== null ? { accountLogin: account.login } : {}),
          ...(driftIds.length > 0 ? { driftIds } : {}),
        },
      });

      return {
        result: { taskId: Number(task.id) },
        audit: receipt,
      };
    },
  );
}

export async function linkExternalAccount(
  db: DopuskDatabase,
  actor: Actor | null,
  accountId: number,
  body: LinkExternalAccountBody,
  options: DriftLinkOptions = {},
): Promise<ExternalAccount> {
  const admin = requireAdmin(actor);
  const id = normalizePositiveId(accountId, "id");
  const targetPersonId = normalizePositiveId(body.personId, "personId");

  if (admin.personId === Number(targetPersonId)) {
    throw new AppError("forbidden", "Cannot link an external account to yourself", {
      reason: "own_account",
    });
  }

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
    async ({ trx, audit: record, clock: trxClock }) => {
      const now = trxClock.now();
      // Lock person before external_account to match snapshot, member import, and offboarding.
      const person = await trx
        .selectFrom("person")
        .select(["id", "login", "full_name", "email", "status", "owner_id"])
        .where("id", "=", targetPersonId)
        .forNoKeyUpdate()
        .executeTakeFirst();

      const account = await trx
        .selectFrom("external_account")
        .selectAll()
        .where("id", "=", id)
        .forUpdate()
        .executeTakeFirst();

      if (!account) {
        throw new AppError("not_found", "External account not found");
      }
      if (account.person_id !== null) {
        if (await isSelfOrOwnedServiceIdentity(trx, account.person_id, admin.personId)) {
          throw new AppError("forbidden", "Cannot modify your own external account", {
            reason: "own_account",
          });
        }
        throw new AppError("conflict", "External account is already linked to a person", {
          reason: "account_linked",
        });
      }
      if (!person) {
        throw new AppError("not_found", "Person not found");
      }
      if (person.owner_id === String(admin.personId)) {
        throw new AppError("forbidden", "Cannot link an external account to yourself", {
          reason: "own_account",
        });
      }
      if (person.status === "disabled") {
        throw new AppError("conflict", "Cannot link an external account to a disabled person", {
          reason: "person_disabled",
        });
      }

      const [system, snapshotObj] = await Promise.all([
        trx
          .selectFrom("target_system")
          .select([
            "code as system_code",
            "name as system_name",
            "mark as system_mark",
            "icon_at as system_icon_at",
          ])
          .where("id", "=", account.system_id)
          .executeTakeFirstOrThrow(),
        trx
          .selectFrom("external_object")
          .select("attrs")
          .where("system_id", "=", account.system_id)
          .where("kind", "=", "account")
          .where("parent_external_id", "=", "")
          .where("external_id", "=", account.external_id)
          .executeTakeFirst(),
      ]);

      const accountEmail = extractSnapshotEmail(snapshotObj?.attrs);
      const normalizedAccountEmail = accountEmail !== undefined ? normalizeEmail(accountEmail) : "";
      const normalizedPersonEmail = person.email !== null ? normalizeEmail(person.email) : "";
      if (
        normalizedAccountEmail.length === 0 ||
        normalizedPersonEmail.length === 0 ||
        normalizedAccountEmail !== normalizedPersonEmail
      ) {
        throw new AppError("conflict", "Account email does not match person email", {
          reason: "email_mismatch",
        });
      }

      await setExternalAccountPerson(trx, account.id, person.id, clock.now());

      if (options.notify) {
        const actorName = await loadActorName(trx, admin.personId, admin.login);
        await options.notify(trx, {
          event: "account.linked",
          dedupeKey: `account.linked:${account.id}:${person.id}`,
          payload: {
            personId: Number(person.id),
            personName: person.full_name,
            actorName,
            accountLogin: account.login ?? account.external_id,
            systemName: system.system_name,
            occurredAt: now.toISOString(),
          },
        });
      }

      // Taken after the last row lock above, as in a manual link: refusing rolls the link back.
      await lockExternalAccountTarget(trx, account.system_id, account.external_id);
      if (await hasActiveTargetClaim(trx, account.system_id, account.external_id, clock.now())) {
        throw new AppError(
          "conflict",
          "External account is currently targeted by an active grant synchronization",
          { reason: "account_linked" },
        );
      }

      const receipt = await record({
        action: AUDIT_ACTION.EXTERNAL_ACCOUNT_LINKED,
        objectType: AUDIT_OBJECT_TYPE.EXTERNAL_ACCOUNT,
        objectId: Number(account.id),
        details: {
          systemCode: system.system_code,
          systemName: system.system_name,
          externalId: account.external_id,
          ...(account.login !== null ? { accountLogin: account.login } : {}),
          personId: Number(person.id),
          personLogin: person.login,
          personName: person.full_name,
        },
      });

      return {
        result: {
          id: Number(account.id),
          system: toSystemRef(system),
          externalId: account.external_id,
          ...(account.login !== null ? { login: account.login } : {}),
          email: accountEmail,
          personId: Number(person.id),
          createdByDopusk: account.created_by_dopusk,
          createdAt: account.created_at.toISOString(),
          ...(account.disabled_at !== null
            ? { disabledAt: account.disabled_at.toISOString() }
            : {}),
        },
        audit: receipt,
      };
    },
  );
}
