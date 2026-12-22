import {
  type AppConfig,
  type ReconcileMode,
  redactSecrets,
  type SystemConfig,
  systemClock,
} from "@dopusk/config";
import type { DB, DopuskDatabase } from "@dopusk/db";
import { type Selectable, sql, type Transaction } from "kysely";
import type { Actor } from "../actor";
import { AUDIT_ACTION, AUDIT_OBJECT_TYPE, audit, flushTransactionAuditLogs } from "../audit";
import { closeBundleGrant, lockBundleGrants } from "../bundles/grants";
import type { Clock } from "../clock";
import { closePasswordOrdersForGrants } from "../database-password/close";
import {
  cancelPendingGrantChanges,
  ExtensionBusyError,
  type ExtensionNotifier,
} from "../extension";
import type { OutboxService, WorkerLogger } from "../outbox";
import { resolveEffectiveReconcileMode } from "../reconcile/mode";
import { revokeGrantDevices } from "./devices";
import { type GrantNotifier, notifyGrantRevoked } from "./notifications";
import { deferRecords, prepareReleases, type ReleaseInput, releaseLiveSources } from "./sources";

const SYSTEM_ACTOR: Actor = { kind: "system", login: "system" };

export interface ExpiryReconcileConfig extends Pick<AppConfig, "reconcileCeiling"> {
  systems: readonly Pick<SystemConfig, "code" | "reconcileCeiling">[];
}

export interface ExpiryRunOptions {
  clock?: Clock;
  correlationId?: string;
  // `error` reports a candidate that failed to expire.
  logger?: Pick<WorkerLogger, "info"> & Partial<Pick<WorkerLogger, "error">>;
  secretValues?: readonly string[];
  outbox: OutboxService;
  notify?: ExtensionNotifier & GrantNotifier;
  reconcileConfig: ExpiryReconcileConfig;
  systems?: readonly SystemConfig[];
}

export interface ExpiryRunResult {
  scanned: number;
  transitioned: number;
}

type ExpiryEntitlement = Pick<
  Selectable<DB["entitlement"]>,
  "id" | "code" | "name" | "reconcile_mode"
> & {
  system_code: string;
  system_name: string;
};

export function getGrantExpiryMode(
  entitlement: Pick<ExpiryEntitlement, "reconcile_mode" | "system_code">,
  config: ExpiryReconcileConfig,
): ReconcileMode {
  return resolveEffectiveReconcileMode({
    entitlementMode: entitlement.reconcile_mode,
    systemCeiling: config.systems.find((system) => system.code === entitlement.system_code)
      ?.reconcileCeiling,
    globalCeiling: config.reconcileCeiling,
  }).mode;
}

export interface DeferredPasswordExpiry {
  personId: string;
  entitlementId: string;
}

// Adds each ended entitlement to the password account its holder has in that system. One statement
// finds, locks and updates the state rows in account order: packages meet their systems in
// different orders, and a merge may move an account to the holder at any moment.
export async function recordDeferredPasswordExpiries(
  trx: Transaction<DB>,
  entries: readonly DeferredPasswordExpiry[],
): Promise<void> {
  if (entries.length === 0) return;
  const personIds = entries.map((entry) => entry.personId);
  const entitlementIds = entries.map((entry) => entry.entitlementId);
  // The update decides from `recorded_ids`, the locked version of the array: a filter on its own
  // row would be checked against the statement snapshot.
  await sql`
    WITH grouped AS (
      SELECT account.id AS external_account_id,
             array_agg(DISTINCT input.entitlement_id ORDER BY input.entitlement_id)
               AS entitlement_ids
        FROM unnest(${personIds}::bigint[], ${entitlementIds}::bigint[])
               AS input (person_id, entitlement_id)
        JOIN entitlement AS target ON target.id = input.entitlement_id
        JOIN external_account AS account
          ON account.person_id = input.person_id AND account.system_id = target.system_id
       GROUP BY account.id
    ), locked AS MATERIALIZED (
      SELECT state.external_account_id,
             state.deferred_entitlement_ids AS recorded_ids,
             grouped.entitlement_ids
        FROM grouped
        JOIN yandex_mdb_password_state AS state
          ON state.external_account_id = grouped.external_account_id
       WHERE state.role_oid IS NOT NULL
         AND (state.access_period > 0
           OR (state.write_kind = 'enable' AND state.write_outcome = 'pending'))
         AND NOT COALESCE(
           state.write_kind = 'end' AND state.write_outcome = 'succeeded' AND state.sessions_ended,
           false
         )
       ORDER BY state.external_account_id ASC
         FOR UPDATE OF state
    )
    UPDATE yandex_mdb_password_state AS state
       SET deferred_entitlement_ids = state.deferred_entitlement_ids || ARRAY(
             SELECT added.id
               FROM unnest(locked.entitlement_ids) AS added (id)
              WHERE NOT (locked.recorded_ids @> ARRAY[added.id])
           )
      FROM locked
     WHERE state.external_account_id = locked.external_account_id
       AND NOT (locked.recorded_ids @> locked.entitlement_ids)
  `.execute(trx);
}

// Changes all the expiry of a grant changes and leaves its audit records to the returned function,
// so that the caller takes every lock of the transaction before the first of them.
export async function prepareExpiry(
  trx: Transaction<DB>,
  target: {
    grant: Pick<Selectable<DB["access_grant"]>, "id" | "person_id">;
    entitlement: ExpiryEntitlement;
    person: Pick<Selectable<DB["person"]>, "id" | "login" | "full_name">;
    requestItem?: { request_id: string };
  },
  effectiveMode: ReconcileMode,
  options: {
    now: Date;
    clock: Clock;
    correlationId?: string;
    secretValues?: readonly string[];
    notify?: ExtensionNotifier & GrantNotifier;
    // Set by a caller that expires several grants, to record their password expiries at once.
    deferredPasswordExpiries?: DeferredPasswordExpiry[];
  },
): Promise<{ status: "revoked" | "revoking"; record: () => Promise<void> }> {
  const { grant, entitlement, person, requestItem } = target;
  const status = effectiveMode === "enforce" ? "revoking" : "revoked";
  const cancelled = deferRecords((input) => audit(trx, SYSTEM_ACTOR, input, options));
  await closePasswordOrdersForGrants(trx, [grant.id], options.now);
  await releaseLiveSources(trx, [grant.id], "expired", options.now);
  await cancelPendingGrantChanges(trx, grant.id, {
    now: options.now,
    notify: options.notify,
    record: cancelled.record,
  });
  await trx
    .updateTable("access_grant")
    .set({
      status,
      revoke_reason: "expired",
      ...(status === "revoked" ? { revoked_at: options.now } : {}),
    })
    .where("id", "=", grant.id)
    .execute();
  if (status === "revoked") {
    await revokeGrantDevices(trx, grant.id, options.now);
    const passwordExpiry = { personId: grant.person_id, entitlementId: entitlement.id };
    if (options.deferredPasswordExpiries) {
      options.deferredPasswordExpiries.push(passwordExpiry);
    } else {
      await recordDeferredPasswordExpiries(trx, [passwordExpiry]);
    }
  }

  if (status === "revoked" && options.notify) {
    await notifyGrantRevoked(trx, options.notify, {
      grantId: grant.id,
      recipientId: Number(grant.person_id),
      resource: entitlement.name,
      holderName: person.full_name,
      revokedAt: options.now,
      reasonCode: "expired",
    });
  }

  const record = async () => {
    await cancelled.flush();
    await audit(
      trx,
      SYSTEM_ACTOR,
      {
        action: AUDIT_ACTION.GRANT_REVOKED,
        objectType: AUDIT_OBJECT_TYPE.ACCESS_GRANT,
        objectId: Number(grant.id),
        correlationId: options.correlationId,
        details: {
          systemCode: entitlement.system_code,
          systemName: entitlement.system_name,
          entitlementId: Number(entitlement.id),
          entitlementCode: entitlement.code,
          entitlementName: entitlement.name,
          personId: Number(person.id),
          personLogin: person.login,
          personName: person.full_name,
          status,
          reason: "expired",
          ...(status === "revoked" ? { effectiveMode } : {}),
          ...(requestItem ? { requestId: Number(requestItem.request_id) } : {}),
        },
      },
      options,
    );
  };
  return { status, record };
}

export async function transitionExpiredGrant(
  ...args: Parameters<typeof prepareExpiry>
): Promise<"revoked" | "revoking"> {
  const expired = await prepareExpiry(...args);
  await expired.record();
  return expired.status;
}

async function releaseDueSources(
  trx: Transaction<DB>,
  grantId: string,
  now: Date,
  correlationId: string,
  options: ExpiryRunOptions,
): Promise<boolean> {
  const due = await trx
    .selectFrom("access_grant_source")
    .select("bundle_grant_id")
    .where("grant_id", "=", grantId)
    .where("released_at", "is", null)
    .where("expires_at", "<=", now)
    .orderBy("id", "asc")
    .execute();
  const clock = options.clock ?? systemClock;
  const auditOptions = { clock, correlationId, secretValues: options.secretValues };
  const releases: ReleaseInput[] = due.map((source) => ({
    grantId,
    scope: source.bundle_grant_id === null ? "direct" : { bundleGrantId: source.bundle_grant_id },
    cause: { reason: "expired" },
  }));
  const recordReleases = await prepareReleases(trx, releases, {
    now,
    clock,
    record: (input) => audit(trx, SYSTEM_ACTOR, { ...input, correlationId }, auditOptions),
    outbox: options.outbox,
    requestedBy: null,
    notify: options.notify,
    systems: options.systems,
    expiry: { reconcileConfig: options.reconcileConfig, notify: options.notify },
    correlationId,
    secretValues: options.secretValues,
    closeRedundantFailedLocally: true,
  });
  await recordReleases();
  return due.length > 0;
}

// A package grant whose term passed is revoked as expired and releases its sources; a grant
// another transaction holds waits for the next run.
async function expireSingleBundleGrant(
  db: DopuskDatabase,
  bundleGrantId: string,
  now: Date,
  correlationId: string,
  options: ExpiryRunOptions,
): Promise<boolean> {
  const clock = options.clock ?? systemClock;
  let committedTrx: Transaction<DB> | undefined;

  const expiry = db.transaction().execute(async (trx) => {
    committedTrx = trx;
    const row = await trx
      .selectFrom("bundle_grant")
      .selectAll()
      .where("id", "=", bundleGrantId)
      .forUpdate()
      .skipLocked()
      .executeTakeFirst();
    if (
      row?.status !== "active" ||
      row.expires_at === null ||
      row.expires_at.getTime() > now.getTime()
    ) {
      return false;
    }
    if ((await lockBundleGrants(trx, row.id, true)) === undefined) {
      return false;
    }
    const auditOptions = { clock, correlationId, secretValues: options.secretValues };
    await closeBundleGrant(
      trx,
      row,
      { reason: "expired" },
      {
        now,
        clock,
        record: (input) => audit(trx, SYSTEM_ACTOR, { ...input, correlationId }, auditOptions),
        outbox: options.outbox,
        requestedBy: null,
        notify: options.notify,
        systems: options.systems,
        expiry: { reconcileConfig: options.reconcileConfig, notify: options.notify },
        correlationId,
        secretValues: options.secretValues,
      },
    );
    return true;
  });
  const transitioned = await expiry.catch((error: unknown) => {
    if (error instanceof ExtensionBusyError) {
      return false;
    }
    throw error;
  });

  if (transitioned && committedTrx) {
    flushTransactionAuditLogs(committedTrx, options.logger);
  }
  return transitioned;
}

async function expireSingleGrant(
  db: DopuskDatabase,
  grantId: string,
  now: Date,
  correlationId: string,
  options: ExpiryRunOptions,
): Promise<boolean> {
  const clock = options.clock ?? systemClock;
  let committedTrx: Transaction<DB> | undefined;

  const expiry = db.transaction().execute(async (trx) => {
    committedTrx = trx;
    const grant = await trx
      .selectFrom("access_grant")
      .select(["id", "person_id", "entitlement_id", "status", "expires_at"])
      .where("id", "=", grantId)
      .forUpdate()
      .skipLocked()
      .executeTakeFirst();

    if (grant?.status !== "active") {
      return false;
    }
    if (grant.expires_at === null || grant.expires_at.getTime() > now.getTime()) {
      return releaseDueSources(trx, grant.id, now, correlationId, options);
    }

    const [entitlement, person] = await Promise.all([
      trx
        .selectFrom("entitlement")
        .innerJoin("target_system", "target_system.id", "entitlement.system_id")
        .select((eb) => [
          "entitlement.id",
          "entitlement.code",
          "entitlement.name",
          "entitlement.reconcile_mode",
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
    ]);

    const effectiveMode = getGrantExpiryMode(entitlement, options.reconcileConfig);
    const expired = await prepareExpiry(trx, { grant, entitlement, person }, effectiveMode, {
      now,
      clock,
      correlationId,
      secretValues: options.secretValues,
      notify: options.notify,
    });
    if (expired.status === "revoking") {
      await options.outbox.enqueue(trx, {
        operation: "sync_grant",
        grantId: grant.id,
        grantStatus: expired.status,
        expiresAt: grant.expires_at,
        requestedBy: null,
      });
    }
    await expired.record();

    return true;
  });
  // An open change held by a concurrent decision rolls the expiry back; the next run expires
  // the grant, as it does a grant whose lock another transaction holds.
  const transitioned = await expiry.catch((error: unknown) => {
    if (error instanceof ExtensionBusyError) {
      return false;
    }
    throw error;
  });

  if (transitioned && committedTrx) {
    flushTransactionAuditLogs(committedTrx, options.logger);
  }
  return transitioned;
}

export async function expireGrants(
  db: DopuskDatabase,
  options: ExpiryRunOptions,
): Promise<ExpiryRunResult> {
  const clock = options.clock ?? systemClock;
  const now = clock.now();
  const correlationId = options.correlationId ?? crypto.randomUUID();

  // Packages go first, so a package that ended releases its sources as one package.
  const bundleCandidates = await db
    .selectFrom("bundle_grant")
    .select("id")
    .where("status", "=", "active")
    .where("expires_at", "<=", now)
    .orderBy("id", "asc")
    .execute();
  let transitioned = 0;
  let failure: { error: unknown } | undefined;
  // A candidate that cannot expire must not keep the ones after it; the run still fails.
  const expire = async (
    candidate: { bundleGrantId: string } | { grantId: string },
    run: () => Promise<boolean>,
  ) => {
    try {
      if (await run()) {
        transitioned += 1;
      }
    } catch (error) {
      failure ??= { error };
      try {
        options.logger?.error?.("grant expiry failed", {
          ...candidate,
          correlationId,
          error: redactSecrets(
            error instanceof Error ? error.message : String(error),
            options.secretValues ?? [],
          ),
        });
      } catch {
        // A failing logger must not stop the run or replace the candidate's error.
      }
    }
  };
  for (const candidate of bundleCandidates) {
    await expire({ bundleGrantId: candidate.id }, () =>
      expireSingleBundleGrant(db, candidate.id, now, correlationId, options),
    );
  }

  // The grant ends when its effective expiry passes; a source that ends earlier leaves the rest.
  const candidates = await db
    .selectFrom("access_grant")
    .select("id")
    .where("status", "=", "active")
    .where((eb) =>
      eb.or([
        eb.and([eb("expires_at", "is not", null), eb("expires_at", "<=", now)]),
        eb.exists(
          eb
            .selectFrom("access_grant_source")
            .select("access_grant_source.id")
            .whereRef("access_grant_source.grant_id", "=", "access_grant.id")
            .where("access_grant_source.released_at", "is", null)
            .where("access_grant_source.expires_at", "<=", now),
        ),
      ]),
    )
    .orderBy("id", "asc")
    .execute();

  for (const candidate of candidates) {
    await expire({ grantId: candidate.id }, () =>
      expireSingleGrant(db, candidate.id, now, correlationId, options),
    );
  }
  if (failure) {
    throw failure.error;
  }

  return { scanned: bundleCandidates.length + candidates.length, transitioned };
}

export async function countExpiredUnrevokedGrants(
  db: DopuskDatabase,
  clock: Clock = systemClock,
): Promise<number> {
  const now = clock.now();
  const row = await db
    .selectFrom("access_grant")
    .select((eb) => eb.fn.count<string>("id").as("cnt"))
    .where("status", "in", ["active", "revoking"])
    .where("expires_at", "is not", null)
    .where("expires_at", "<=", now)
    .executeTakeFirst();

  return Number(row?.cnt ?? 0);
}
