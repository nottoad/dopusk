import type { SystemConfig } from "@dopusk/config";
import { externalRefSchema, type GrantBundleHolder } from "@dopusk/contract";
import type { DB } from "@dopusk/db";
import type { Selectable, Transaction } from "kysely";
import {
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
  type AuditDetails,
  type AuditReceipt,
  type RecordAuditInput,
} from "../audit";
import type { Clock } from "../clock";
import { findSystemConnection, getConnectorSchema } from "../connector-schemas";
import { closePasswordOrdersForGrants } from "../database-password/close";
import { AppError } from "../errors";
import { cancelPendingGrantChanges } from "../extension/cancel";
import type { ExtensionNotifier } from "../extension/notifications";
import {
  lockPersonSystemAccess,
  lockPersonSystemAdvisory,
  lockReferencedPeople,
} from "../external-accounts/snapshot-presence";
import type { OutboxService, OutboxTaskRecord } from "../outbox";
import { revokeGrantDevices } from "./devices";
import { type ExpiryReconcileConfig, getGrantExpiryMode, transitionExpiredGrant } from "./expiry";
import { isEffectiveGrant } from "./mine";
import type { GrantNotifier } from "./notifications";
import { cancelUndeliveredItems, type UndeliveredCancelReason } from "./undelivered";

export type SourceReleaseReason = "expired" | "manual" | "given_up" | "offboarding";
export type SourceScope = "all" | "direct" | { bundleGrantId: string };

export interface GrantTerms {
  level: string | null;
  expiresAt: Date | null;
}

export interface SourcesContext {
  now: Date;
  clock: Clock;
  record: (input: RecordAuditInput) => Promise<AuditReceipt>;
  outbox: OutboxService;
  requestedBy: number | null;
  notify?: ExtensionNotifier;
  systems?: readonly SystemConfig[];
  // Required only when sources are released as expired: the effective mode decides the transition.
  expiry?: {
    reconcileConfig: ExpiryReconcileConfig;
    notify?: ExtensionNotifier & GrantNotifier;
  };
  correlationId?: string;
  secretValues?: readonly string[];
  // Ends a failed grant in the database alone when another open grant holds the same access:
  // moving it to revoking would break the one-open-grant index.
  closeRedundantFailedLocally?: boolean;
}

// What a release that leaves no source behind records on the grant.
export interface ReleaseCause {
  reason: SourceReleaseReason;
  comment?: string;
  details?: AuditDetails;
}

export interface RecomputeResult {
  status: string;
  task?: OutboxTaskRecord;
}

type SourceRow = Pick<
  Selectable<DB["access_grant_source"]>,
  "id" | "bundle_grant_id" | "request_item_id" | "level" | "expires_at"
>;

const OPEN_STATUSES = ["pending", "active", "failed"];

const RELEASED_ITEM_REASON = {
  expired: "term_passed",
  manual: "grant_revoked",
  given_up: "grant_revoked",
  offboarding: "offboarding",
} as const satisfies Record<SourceReleaseReason, UndeliveredCancelReason>;

// I3: a perpetual source keeps the grant perpetual, otherwise the latest expiry wins. The level is
// the highest on the connector's full ladder, a source without a level holding the entitlement's
// default and a level off the ladder ranking below every other.
export function effectiveTerms(
  sources: readonly GrantTerms[],
  ladder: readonly string[],
  defaultLevel: string | null,
): GrantTerms {
  let expiresAt: Date | null = null;
  let perpetual = false;
  let level: string | null = null;
  let rank = Number.NEGATIVE_INFINITY;
  for (const source of sources) {
    if (source.expiresAt === null) {
      perpetual = true;
    } else if (expiresAt === null || source.expiresAt.getTime() > expiresAt.getTime()) {
      expiresAt = source.expiresAt;
    }
    const value = source.level ?? defaultLevel;
    const sourceRank = value === null ? -2 : ladder.indexOf(value);
    if (sourceRank > rank) {
      rank = sourceRank;
      level = value;
    }
  }
  const allWithoutLevel = sources.every((source) => source.level === null);
  return {
    level: allWithoutLevel ? null : level,
    expiresAt: perpetual ? null : expiresAt,
  };
}

function sameTerms(a: GrantTerms, b: GrantTerms): boolean {
  return a.level === b.level && a.expiresAt?.getTime() === b.expiresAt?.getTime();
}

function sourceTerms(source: Pick<SourceRow, "level" | "expires_at">): GrantTerms {
  return { level: source.level, expiresAt: source.expires_at };
}

async function loadSubject(trx: Transaction<DB>, grantId: string) {
  const grant = await trx
    .selectFrom("access_grant")
    .selectAll()
    .where("id", "=", grantId)
    .forUpdate()
    .executeTakeFirst();
  if (!grant) {
    throw new AppError("not_found", "Grant not found");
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
        "entitlement.external_ref",
        "entitlement.system_id",
        "target_system.connector_type",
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
  return { grant, entitlement, person };
}

type Subject = Awaited<ReturnType<typeof loadSubject>>;

function ladderTerms(subject: Subject, sources: readonly GrantTerms[], ctx: SourcesContext) {
  const { entitlement } = subject;
  const ref = externalRefSchema.safeParse(entitlement.external_ref);
  const connection = findSystemConnection(
    ctx.systems,
    entitlement.system_code,
    entitlement.connector_type,
  );
  const ladder = ref.success
    ? (getConnectorSchema(entitlement.connector_type, connection)?.levels?.(ref.data.object) ?? [])
    : [];
  return effectiveTerms(sources, ladder, ref.success ? (ref.data.level ?? null) : null);
}

function loadLiveSources(trx: Transaction<DB>, grantId: string): Promise<SourceRow[]> {
  return trx
    .selectFrom("access_grant_source")
    .select(["id", "bundle_grant_id", "request_item_id", "level", "expires_at"])
    .where("grant_id", "=", grantId)
    .where("released_at", "is", null)
    .orderBy("id", "asc")
    .execute();
}

function grantTerms(grant: Subject["grant"]): GrantTerms {
  return { level: grant.level, expiresAt: grant.expires_at };
}

function revokedDetails(subject: Subject) {
  const { entitlement, person } = subject;
  return {
    systemCode: entitlement.system_code,
    systemName: entitlement.system_name,
    entitlementId: Number(entitlement.id),
    entitlementCode: entitlement.code,
    entitlementName: entitlement.name,
    personId: Number(person.id),
    personLogin: person.login,
    personName: person.full_name,
  };
}

function enqueueSync(
  ctx: SourcesContext,
  trx: Transaction<DB>,
  grantId: string,
  grantStatus: "pending" | "active" | "revoking",
  expiresAt: Date | null,
) {
  return ctx.outbox.enqueue(trx, {
    operation: "sync_grant",
    grantId,
    grantStatus,
    expiresAt,
    requestedBy: ctx.requestedBy,
  });
}

function expiryMode(subject: Subject, ctx: SourcesContext) {
  if (!ctx.expiry) {
    throw new AppError("internal", "Expired sources need the reconcile configuration");
  }
  return getGrantExpiryMode(subject.entitlement, ctx.expiry.reconcileConfig);
}

async function hasOtherOpenGrant(trx: Transaction<DB>, grant: Subject["grant"]): Promise<boolean> {
  const other = await trx
    .selectFrom("access_grant")
    .select("id")
    .where("person_id", "=", grant.person_id)
    .where("entitlement_id", "=", grant.entitlement_id)
    .where("status", "in", ["pending", "active", "revoking"])
    .where("id", "!=", grant.id)
    .executeTakeFirst();
  return other !== undefined;
}

// Closes what waited on a grant that ends and records its revocation.
async function settleRevocation(
  trx: Transaction<DB>,
  subject: Subject,
  ctx: SourcesContext,
  cause: ReleaseCause,
  status: "revoking" | "revoked",
): Promise<void> {
  const { grant } = subject;
  await cancelPendingGrantChanges(trx, grant.id, {
    now: ctx.now,
    notify: ctx.notify,
    record: ctx.record,
  });
  await cancelUndeliveredItems(trx, [grant.id], RELEASED_ITEM_REASON[cause.reason], {
    now: ctx.now,
    record: ctx.record,
    ...(cause.comment !== undefined ? { comment: cause.comment } : {}),
  });
  await ctx.record({
    action: AUDIT_ACTION.GRANT_REVOKED,
    objectType: AUDIT_OBJECT_TYPE.ACCESS_GRANT,
    objectId: Number(grant.id),
    details: {
      ...revokedDetails(subject),
      status,
      reason: cause.reason,
      ...(cause.comment !== undefined ? { comment: cause.comment } : {}),
      ...cause.details,
    },
  });
}

// The grant lost its last source: it leaves the system the way its last release says.
async function endGrant(
  trx: Transaction<DB>,
  subject: Subject,
  ctx: SourcesContext,
  cause: ReleaseCause,
): Promise<RecomputeResult> {
  const { grant } = subject;
  if (grant.status === "failed") {
    await closePasswordOrdersForGrants(trx, [grant.id], ctx.now);
    // The other grant keeps the access, so no job takes it from the system.
    if (ctx.closeRedundantFailedLocally && (await hasOtherOpenGrant(trx, grant))) {
      await revokeGrantDevices(trx, grant.id, ctx.now);
      await trx
        .updateTable("access_grant")
        .set({ status: "revoked", revoked_at: ctx.now, revoke_reason: cause.reason })
        .where("id", "=", grant.id)
        .execute();
      await settleRevocation(trx, subject, ctx, cause, "revoked");
      return { status: "revoked" };
    }
    await trx
      .updateTable("access_grant")
      .set({ status: "revoking", revoke_reason: cause.reason })
      .where("id", "=", grant.id)
      .execute();
    const task = await enqueueSync(ctx, trx, grant.id, "revoking", grant.expires_at);
    return { status: "revoking", task };
  }

  if (cause.reason === "expired") {
    const status = await transitionExpiredGrant(trx, subject, expiryMode(subject, ctx), {
      now: ctx.now,
      clock: ctx.clock,
      correlationId: ctx.correlationId,
      secretValues: ctx.secretValues,
      notify: ctx.expiry?.notify,
    });
    const task =
      status === "revoking"
        ? await enqueueSync(ctx, trx, grant.id, "revoking", grant.expires_at)
        : undefined;
    await cancelUndeliveredItems(trx, [grant.id], "term_passed", {
      now: ctx.now,
      record: ctx.record,
    });
    return { status, task };
  }

  await closePasswordOrdersForGrants(trx, [grant.id], ctx.now);
  await trx
    .updateTable("access_grant")
    .set({ status: "revoking", revoke_reason: cause.reason })
    .where("id", "=", grant.id)
    .execute();
  const task = await enqueueSync(ctx, trx, grant.id, "revoking", grant.expires_at);
  await settleRevocation(trx, subject, ctx, cause, "revoking");
  return { status: "revoking", task };
}

async function applyRecompute(
  trx: Transaction<DB>,
  subject: Subject,
  live: readonly SourceRow[],
  ctx: SourcesContext,
  cause: ReleaseCause | undefined,
): Promise<RecomputeResult> {
  const { grant } = subject;
  if (!OPEN_STATUSES.includes(grant.status)) {
    return { status: grant.status };
  }
  if (live.length === 0) {
    if (!cause) {
      throw new AppError("internal", "A grant without sources needs a release reason");
    }
    return endGrant(trx, subject, ctx, cause);
  }

  const terms = ladderTerms(subject, live.map(sourceTerms), ctx);
  if (
    !isEffectiveGrant(grant, ctx.now) ||
    !isEffectiveGrant({ ...grant, expires_at: terms.expiresAt }, ctx.now)
  ) {
    await closePasswordOrdersForGrants(trx, [grant.id], ctx.now);
  }
  if (sameTerms(terms, grantTerms(grant))) {
    return { status: grant.status };
  }
  await trx
    .updateTable("access_grant")
    .set({ level: terms.level, expires_at: terms.expiresAt })
    .where("id", "=", grant.id)
    .execute();
  // An expiry outside enforce leaves the system as it is; reconciliation shows what remains.
  const reaches =
    grant.status === "active" &&
    !(cause?.reason === "expired" && expiryMode(subject, ctx) !== "enforce");
  const task = reaches
    ? await enqueueSync(ctx, trx, grant.id, "active", terms.expiresAt)
    : undefined;
  return { status: grant.status, task };
}

// Recomputes the effective level and expiry of a grant from its live sources under the grant row
// lock. A grant left without sources ends with `cause`.
export async function recomputeGrant(
  trx: Transaction<DB>,
  grantId: string,
  ctx: SourcesContext,
  cause?: ReleaseCause,
): Promise<RecomputeResult> {
  const subject = await loadSubject(trx, grantId);
  return applyRecompute(trx, subject, await loadLiveSources(trx, grantId), ctx, cause);
}

// Created together with the grant it holds (I4): request approval, member import, accepted drift.
export async function insertDirectSource(
  trx: Transaction<DB>,
  source: {
    grantId: string;
    requestItemId: string | null;
    level: string | null;
    expiresAt: Date | null;
    createdAt: Date;
  },
): Promise<void> {
  await trx
    .insertInto("access_grant_source")
    .values({
      grant_id: source.grantId,
      request_item_id: source.requestItemId,
      level: source.level,
      expires_at: source.expiresAt,
      created_at: source.createdAt,
    })
    .execute();
}

// Marks live sources of the grants released without recomputing them: the callers move the grants
// out of the system themselves (I2).
export async function releaseLiveSources(
  trx: Transaction<DB>,
  grantIds: readonly string[],
  reason: SourceReleaseReason,
  now: Date,
): Promise<void> {
  if (grantIds.length === 0) {
    return;
  }
  await trx
    .updateTable("access_grant_source")
    .set({ released_at: now, release_reason: reason })
    .where("grant_id", "in", grantIds)
    .where("released_at", "is", null)
    .execute();
}

async function assertNoOpenChange(trx: Transaction<DB>, grantId: string): Promise<void> {
  const open = await trx
    .selectFrom("request_item")
    .select("id")
    .where("grant_id", "=", grantId)
    .where("kind", "in", ["extension", "level", "revocation"])
    .where("status", "in", ["pending", "approved"])
    .executeTakeFirst();
  if (open) {
    throw new AppError("conflict", "Another change of this access is in progress", {
      reason: "bundle_component_busy",
      grantId: Number(grantId),
    });
  }
}

// Holds the right of `personId` to `entitlementId` with one more source: the open grant of the pair
// gains it, or a new pending grant is created for it.
export async function attachSource(
  trx: Transaction<DB>,
  input: {
    personId: string;
    entitlementId: string;
    bundleGrantId: string;
    requestItemId: string;
    level: string | null;
    expiresAt: Date | null;
  },
  ctx: SourcesContext,
): Promise<{ grantId: string; status: string; attached: boolean }> {
  const open = await trx
    .selectFrom("access_grant")
    .select(["id", "status"])
    .where("person_id", "=", input.personId)
    .where("entitlement_id", "=", input.entitlementId)
    .where("status", "in", ["pending", "active", "revoking"])
    .forUpdate()
    .executeTakeFirst();

  if (!open) {
    const { system_id: systemId } = await trx
      .selectFrom("entitlement")
      .select("system_id")
      .where("id", "=", input.entitlementId)
      .executeTakeFirstOrThrow();
    await lockPersonSystemAccess(trx, input.personId, systemId, {
      entitlementIds: [input.entitlementId],
    });
    const grant = await trx
      .insertInto("access_grant")
      .values({
        person_id: input.personId,
        entitlement_id: input.entitlementId,
        request_item_id: input.requestItemId,
        origin: "request",
        status: "pending",
        valid_from: ctx.now,
        expires_at: input.expiresAt,
        level: input.level,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await insertBundleSource(trx, grant.id, input, ctx.now);
    await enqueueSync(ctx, trx, grant.id, "pending", input.expiresAt);
    await recordSourceChange(trx, ctx, {
      action: AUDIT_ACTION.GRANT_SOURCE_ADDED,
      grantId: grant.id,
      bundleGrantId: input.bundleGrantId,
      before: { level: null, expiresAt: null },
      after: { level: input.level, expiresAt: input.expiresAt },
    });
    return { grantId: grant.id, status: "pending", attached: false };
  }

  if (open.status === "revoking") {
    throw new AppError("conflict", "The access is being revoked", {
      reason: "bundle_component_busy",
      grantId: Number(open.id),
    });
  }
  await assertNoOpenChange(trx, open.id);
  const subject = await loadSubject(trx, open.id);
  await insertBundleSource(trx, open.id, input, ctx.now);
  const live = await loadLiveSources(trx, open.id);
  const result = await applyRecompute(trx, subject, live, ctx, undefined);
  await recordSourceChange(trx, ctx, {
    action: AUDIT_ACTION.GRANT_SOURCE_ADDED,
    grantId: open.id,
    bundleGrantId: input.bundleGrantId,
    before: grantTerms(subject.grant),
    after: ladderTerms(subject, live.map(sourceTerms), ctx),
  });
  return { grantId: open.id, status: result.status, attached: true };
}

async function insertBundleSource(
  trx: Transaction<DB>,
  grantId: string,
  input: {
    bundleGrantId: string;
    requestItemId: string;
    level: string | null;
    expiresAt: Date | null;
  },
  now: Date,
): Promise<void> {
  await trx
    .insertInto("access_grant_source")
    .values({
      grant_id: grantId,
      bundle_grant_id: input.bundleGrantId,
      request_item_id: input.requestItemId,
      level: input.level,
      expires_at: input.expiresAt,
      created_at: now,
    })
    .execute();
}

async function recordSourceChange(
  trx: Transaction<DB>,
  ctx: SourcesContext,
  change: {
    action: typeof AUDIT_ACTION.GRANT_SOURCE_ADDED | typeof AUDIT_ACTION.GRANT_SOURCE_RELEASED;
    grantId: string;
    bundleGrantId: string | null;
    reason?: SourceReleaseReason;
    before: GrantTerms;
    after: GrantTerms;
  },
): Promise<void> {
  const remaining = await trx
    .selectFrom("access_grant_source")
    .select((eb) => eb.fn.countAll<string>().as("count"))
    .where("grant_id", "=", change.grantId)
    .where("released_at", "is", null)
    .executeTakeFirstOrThrow();
  await ctx.record({
    action: change.action,
    objectType: AUDIT_OBJECT_TYPE.ACCESS_GRANT,
    objectId: Number(change.grantId),
    details: {
      sourceKind: change.bundleGrantId === null ? "direct" : "bundle",
      ...(change.bundleGrantId !== null ? { bundleGrantId: Number(change.bundleGrantId) } : {}),
      ...(change.reason !== undefined ? { reason: change.reason } : {}),
      remainingSources: Number(remaining.count),
      levelBefore: change.before.level,
      levelAfter: change.after.level,
      expiresAtBefore: change.before.expiresAt?.toISOString() ?? null,
      expiresAtAfter: change.after.expiresAt?.toISOString() ?? null,
    },
  });
}

// Ending a failed grant creates a self-unlink blocker. Call before the first audit record of the
// transaction. The holder row is not locked: ending writes no row that references the holder, and
// locking it after the grant rows would deadlock with a writer that locks the person first.
export async function lockEndingFailedGrants(
  trx: Transaction<DB>,
  grantIds: readonly string[],
  requestedBy: SourcesContext["requestedBy"],
): Promise<void> {
  if (grantIds.length === 0) return;
  const failed = await trx
    .selectFrom("access_grant")
    .innerJoin("entitlement", "entitlement.id", "access_grant.entitlement_id")
    .select(["access_grant.person_id", "entitlement.system_id"])
    .where("access_grant.id", "in", grantIds)
    .where("access_grant.status", "=", "failed")
    .orderBy("entitlement.system_id", "asc")
    .execute();
  if (failed.length > 0 && requestedBy !== undefined && requestedBy !== null) {
    await lockReferencedPeople(trx, [String(requestedBy)]);
  }
  for (const grant of failed) {
    await lockPersonSystemAdvisory(trx, grant.person_id, grant.system_id, "shared");
  }
}

// Releases the live sources in `scope` and recomputes the grant. Releasing nothing changes nothing,
// so a repeated call is safe; scope `all` ends an open grant even when it had no source to release.
export async function releaseSources(
  trx: Transaction<DB>,
  input: { grantId: string; scope: SourceScope; cause: ReleaseCause },
  ctx: SourcesContext,
): Promise<RecomputeResult> {
  const subject = await loadSubject(trx, input.grantId);
  if (subject.grant.status === "failed") {
    await lockEndingFailedGrants(trx, [input.grantId], ctx.requestedBy);
  }
  const { scope, cause } = input;
  let release = trx
    .updateTable("access_grant_source")
    .set({ released_at: ctx.now, release_reason: cause.reason })
    .where("grant_id", "=", input.grantId)
    .where("released_at", "is", null);
  if (scope === "direct") {
    release = release.where("bundle_grant_id", "is", null);
  } else if (scope !== "all") {
    release = release.where("bundle_grant_id", "=", scope.bundleGrantId);
  }
  const released = await release.returning(["id", "bundle_grant_id", "request_item_id"]).execute();
  if (released.length === 0 && scope !== "all") {
    return { status: subject.grant.status };
  }

  const live = await loadLiveSources(trx, input.grantId);
  const releasedItemIds = released.flatMap((source) =>
    source.request_item_id === null ? [] : [source.request_item_id],
  );
  if (live.length > 0 && releasedItemIds.length > 0) {
    await cancelUndeliveredItems(trx, [input.grantId], RELEASED_ITEM_REASON[cause.reason], {
      now: ctx.now,
      record: ctx.record,
      itemIds: releasedItemIds,
      ...(cause.comment !== undefined ? { comment: cause.comment } : {}),
    });
  }
  const before = grantTerms(subject.grant);
  const after = live.length > 0 ? ladderTerms(subject, live.map(sourceTerms), ctx) : before;
  for (const source of released) {
    await recordSourceChange(trx, ctx, {
      action: AUDIT_ACTION.GRANT_SOURCE_RELEASED,
      grantId: input.grantId,
      bundleGrantId: source.bundle_grant_id,
      reason: cause.reason,
      before,
      after,
    });
  }
  return applyRecompute(trx, subject, live, ctx, cause);
}

// Request items held by the live sources of the grant, plus the item that created it.
export async function liveSourceItemIds(
  trx: Transaction<DB>,
  grant: { id: string; request_item_id: string | null },
): Promise<string[]> {
  const rows = await trx
    .selectFrom("access_grant_source")
    .select("request_item_id")
    .where("grant_id", "=", grant.id)
    .where("released_at", "is", null)
    .where("request_item_id", "is not", null)
    .execute();
  const ids = new Set(rows.flatMap((row) => (row.request_item_id ? [row.request_item_id] : [])));
  if (grant.request_item_id !== null) {
    ids.add(grant.request_item_id);
  }
  return [...ids].sort((a, b) => Number(a) - Number(b));
}

// Access packages holding the grant through a live source.
export async function bundleHolders(
  trx: Transaction<DB>,
  grantId: string,
): Promise<GrantBundleHolder[]> {
  const rows = await trx
    .selectFrom("access_grant_source")
    .innerJoin("bundle_grant", "bundle_grant.id", "access_grant_source.bundle_grant_id")
    .innerJoin("access_bundle", "access_bundle.id", "bundle_grant.bundle_id")
    .select([
      "bundle_grant.id as bundle_grant_id",
      "access_bundle.id as bundle_id",
      "access_bundle.name as bundle_name",
    ])
    .where("access_grant_source.grant_id", "=", grantId)
    .where("access_grant_source.released_at", "is", null)
    .orderBy("bundle_grant.id", "asc")
    .execute();
  return rows.map((row) => ({
    bundleGrantId: Number(row.bundle_grant_id),
    bundle: { id: Number(row.bundle_id), name: row.bundle_name },
  }));
}

// Extension, level change and accepting an observed level act on the direct source only: a grant
// that an access package also holds changes through the package.
export async function assertDirectlyManaged(trx: Transaction<DB>, grantId: string): Promise<void> {
  const bundled = await trx
    .selectFrom("access_grant_source")
    .select("id")
    .where("grant_id", "=", grantId)
    .where("released_at", "is", null)
    .where("bundle_grant_id", "is not", null)
    .executeTakeFirst();
  if (bundled) {
    throw new AppError("conflict", "The access is managed by an access package", {
      reason: "bundle_managed",
      grantId: Number(grantId),
    });
  }
}

// Writes new terms of a directly held grant to its direct source and to the grant row, which
// mirrors that source while no access package holds the grant.
export async function setDirectTerms(
  trx: Transaction<DB>,
  grantId: string,
  terms: Partial<GrantTerms>,
  now: Date,
): Promise<void> {
  const grant = await trx
    .selectFrom("access_grant")
    .select(["status", "valid_from", "expires_at"])
    .where("id", "=", grantId)
    .forUpdate()
    .executeTakeFirst();
  if (
    grant &&
    (!isEffectiveGrant(grant, now) ||
      !isEffectiveGrant(
        {
          ...grant,
          expires_at: terms.expiresAt === undefined ? grant.expires_at : terms.expiresAt,
        },
        now,
      ))
  ) {
    await closePasswordOrdersForGrants(trx, [grantId], now);
  }
  const set = {
    ...(terms.level !== undefined ? { level: terms.level } : {}),
    ...(terms.expiresAt !== undefined ? { expires_at: terms.expiresAt } : {}),
  };
  await trx
    .updateTable("access_grant_source")
    .set(set)
    .where("grant_id", "=", grantId)
    .where("bundle_grant_id", "is", null)
    .where("released_at", "is", null)
    .execute();
  await trx.updateTable("access_grant").set(set).where("id", "=", grantId).execute();
}
