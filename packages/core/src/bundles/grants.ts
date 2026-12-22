import type { SystemConfig } from "@dopusk/config";
import {
  type BundleGrantSummary,
  type RevokeBundleGrantBody,
  revokeReasonSchema,
} from "@dopusk/contract";
import type { DB, DopuskDatabase } from "@dopusk/db";
import type { Selectable, Transaction } from "kysely";
import type { Actor } from "../actor";
import {
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
  type AuditLogger,
  type AuditReceipt,
  auditedTransaction,
} from "../audit";
import type { UserActor } from "../auth";
import { recalculateRequestStatuses } from "../catalog/request-status";
import type { Clock } from "../clock";
import { AppError } from "../errors";
import { ExtensionBusyError, type ExtensionNotifier, waitForExtensionHolders } from "../extension";
import {
  attachSource,
  deferRecords,
  lockEndingFailedGrants,
  prepareReleases,
  type ReleaseCause,
  type SourcesContext,
} from "../grants/sources";
import type { OutboxService } from "../outbox";

export type BundleGrantRow = Selectable<DB["bundle_grant"]>;

export interface BundleComponentInput {
  entitlementId: string;
  requestItemId: string;
  level: string | null;
}

export interface ActivatedComponent {
  grantId: string;
  entitlementId: string;
  attached: boolean;
  level: string | null;
  status: string;
}

const MAX_EXTENSION_BUSY_ATTEMPTS = 3;

export function toSummary(
  row: BundleGrantRow,
  bundle: { id: string; code: string; name: string },
): BundleGrantSummary {
  return {
    id: Number(row.id),
    bundle: { id: Number(bundle.id), code: bundle.code, name: bundle.name },
    personId: Number(row.person_id),
    status: row.status === "revoked" ? "revoked" : "active",
    validFrom: row.valid_from.toISOString(),
    ...(row.expires_at !== null ? { expiresAt: row.expires_at.toISOString() } : {}),
    ...(row.revoked_at !== null ? { revokedAt: row.revoked_at.toISOString() } : {}),
    ...(row.revoke_reason !== null
      ? { revokeReason: revokeReasonSchema.parse(row.revoke_reason) }
      : {}),
  };
}

function loadBundle(trx: Transaction<DB>, bundleId: string) {
  return trx
    .selectFrom("access_bundle")
    .select(["id", "code", "name"])
    .where("id", "=", bundleId)
    .executeTakeFirstOrThrow();
}

// Grants a package to a person in the caller's transaction: the person must be active and must not
// hold the package yet, and every component holds its access through one more source. Any refusal
// rolls the whole activation back.
export async function activateBundle(
  trx: Transaction<DB>,
  input: {
    requestId: string;
    personId: string;
    bundleId: string;
    expiresAt: Date | null;
    components: readonly BundleComponentInput[];
  },
  ctx: SourcesContext,
): Promise<{ bundleGrantId: string; components: ActivatedComponent[] }> {
  const person = await trx
    .selectFrom("person")
    .select(["id", "login", "full_name", "status"])
    .where("id", "=", input.personId)
    .forUpdate()
    .executeTakeFirst();
  if (!person) {
    throw new AppError("not_found", "Person not found");
  }
  if (person.status !== "active") {
    throw new AppError("conflict", "The person is not active", {
      ...(person.status === "disabled" ? { reason: "person_disabled" as const } : {}),
    });
  }
  if (input.expiresAt !== null && input.expiresAt.getTime() <= ctx.now.getTime()) {
    throw new AppError("validation", "The package term has already passed", {
      issues: [{ path: "expiresAt", message: "term_passed" }],
    });
  }

  const inserted = await trx
    .insertInto("bundle_grant")
    .values({
      person_id: input.personId,
      bundle_id: input.bundleId,
      request_id: input.requestId,
      valid_from: ctx.now,
      expires_at: input.expiresAt,
    })
    .onConflict((oc) =>
      oc.columns(["person_id", "bundle_id"]).where("status", "=", "active").doNothing(),
    )
    .returning("id")
    .executeTakeFirst();
  if (!inserted) {
    throw new AppError("conflict", "The person already has this access package", {
      reason: "bundle_already_granted",
    });
  }

  const components = [...input.components].sort(
    (a, b) => Number(a.entitlementId) - Number(b.entitlementId),
  );
  // The open grants are locked before the first audit record, as the audit chain requires.
  await trx
    .selectFrom("access_grant")
    .select("id")
    .where("person_id", "=", input.personId)
    .where(
      "entitlement_id",
      "in",
      components.map((component) => component.entitlementId),
    )
    .where("status", "in", ["pending", "active", "revoking"])
    .orderBy("id")
    .forUpdate()
    .execute();

  const activated: ActivatedComponent[] = [];
  for (const component of components) {
    const attached = await attachSource(
      trx,
      {
        personId: input.personId,
        entitlementId: component.entitlementId,
        bundleGrantId: inserted.id,
        requestItemId: component.requestItemId,
        level: component.level,
        expiresAt: input.expiresAt,
      },
      ctx,
    );
    activated.push({
      grantId: attached.grantId,
      entitlementId: component.entitlementId,
      attached: attached.attached,
      level: component.level,
      status: attached.status,
    });
  }

  const bundle = await loadBundle(trx, input.bundleId);
  await ctx.record({
    action: AUDIT_ACTION.BUNDLE_GRANT_GRANTED,
    objectType: AUDIT_OBJECT_TYPE.BUNDLE_GRANT,
    objectId: Number(inserted.id),
    details: {
      bundleId: Number(bundle.id),
      bundleCode: bundle.code,
      bundleName: bundle.name,
      personId: Number(person.id),
      personLogin: person.login,
      personName: person.full_name,
      requestId: Number(input.requestId),
      expiresAt: input.expiresAt?.toISOString() ?? null,
      components: activated.map((component) => ({
        grantId: Number(component.grantId),
        entitlementId: Number(component.entitlementId),
        attached: component.attached,
        level: component.level,
      })),
    },
  });
  return { bundleGrantId: inserted.id, components: activated };
}

function liveGrantIds(trx: Transaction<DB>, bundleGrantId: string) {
  return trx
    .selectFrom("access_grant_source")
    .select("grant_id")
    .distinct()
    .where("bundle_grant_id", "=", bundleGrantId)
    .where("released_at", "is", null)
    .orderBy("grant_id")
    .execute()
    .then((rows) => rows.map((row) => row.grant_id));
}

// Grants still held by the package, locked in ID order; `skipLocked` returns undefined when another
// transaction holds one of them.
export async function lockBundleGrants(
  trx: Transaction<DB>,
  bundleGrantId: string,
  skipLocked = false,
): Promise<string[] | undefined> {
  const ids = await liveGrantIds(trx, bundleGrantId);
  if (ids.length === 0) {
    return ids;
  }
  const query = trx
    .selectFrom("access_grant")
    .select("id")
    .where("id", "in", ids)
    .orderBy("id")
    .forUpdate();
  const locked = await (skipLocked ? query.skipLocked() : query).execute();
  return locked.length === ids.length ? ids : undefined;
}

// Cancels pending extension items of the package grant being closed, taking SKIP LOCKED on
// requests and items so a concurrent decision holds precedence via ExtensionBusyError.
async function cancelPendingBundleExtensions(
  trx: Transaction<DB>,
  bundleGrant: Pick<BundleGrantRow, "bundle_id" | "person_id">,
  ctx: SourcesContext,
): Promise<void> {
  const pending = await trx
    .selectFrom("request_item")
    .innerJoin("request", "request.id", "request_item.request_id")
    .select(["request_item.id", "request_item.request_id"])
    .where("request.bundle_id", "=", bundleGrant.bundle_id)
    .where("request.beneficiary_id", "=", bundleGrant.person_id)
    .where("request_item.kind", "=", "extension")
    .where("request_item.status", "=", "pending")
    .orderBy("request_item.id", "asc")
    .execute();
  if (pending.length === 0) {
    return;
  }

  const requestIds = [...new Set(pending.map((row) => row.request_id))];
  const lockedRequests = await trx
    .selectFrom("request")
    .select("id")
    .where("id", "in", requestIds)
    .orderBy("id", "asc")
    .forUpdate()
    .skipLocked()
    .execute();
  const lockedRequestIds = new Set(lockedRequests.map((row) => row.id));
  const busyRequestIds = requestIds.filter((id) => !lockedRequestIds.has(id));
  if (busyRequestIds.length > 0) {
    throw new ExtensionBusyError(busyRequestIds, []);
  }

  const lockedItems = await trx
    .selectFrom("request_item")
    .innerJoin("entitlement", "entitlement.id", "request_item.entitlement_id")
    .innerJoin("request", "request.id", "request_item.request_id")
    .select((eb) => [
      "request_item.id",
      "request_item.request_id",
      "request_item.status",
      "request_item.grant_id",
      "request.beneficiary_id",
      "request.author_id",
      eb.ref("entitlement.name").as("resource"),
    ])
    .where(
      "request_item.id",
      "in",
      pending.map((row) => row.id),
    )
    .orderBy("request_item.id", "asc")
    .forUpdate("request_item")
    .skipLocked()
    .execute();
  const lockedItemIds = new Set(lockedItems.map((row) => row.id));
  const busyItemIds = pending.map((row) => row.id).filter((id) => !lockedItemIds.has(id));
  if (busyItemIds.length > 0) {
    throw new ExtensionBusyError([], busyItemIds);
  }

  const items = lockedItems.filter((item) => item.status === "pending");
  if (items.length === 0) {
    return;
  }

  const cancelledAt = ctx.now.toISOString();
  await trx
    .updateTable("request_item")
    .set({ status: "cancelled", cancel_reason: "grant_revoked" })
    .where(
      "id",
      "in",
      items.map((item) => item.id),
    )
    .execute();
  await recalculateRequestStatuses(
    trx,
    items.map((item) => item.request_id),
    ctx.now,
  );
  for (const item of items) {
    await ctx.notify?.(trx, {
      event: "extension.cancelled_grant_revoked",
      dedupeKey: `extension.cancelled_grant_revoked:${item.id}`,
      recipientId: Number(item.author_id),
      recipients: [...new Set([Number(item.author_id), Number(item.beneficiary_id)])],
      payload: {
        requestId: Number(item.request_id),
        resource: item.resource,
        cancelledAt,
      },
    });
    await ctx.record({
      action: AUDIT_ACTION.REQUEST_ITEM_CANCELLED,
      objectType: AUDIT_OBJECT_TYPE.REQUEST_ITEM,
      objectId: Number(item.id),
      details: {
        requestId: Number(item.request_id),
        entitlementName: item.resource,
        ...(item.grant_id !== null ? { grantId: Number(item.grant_id) } : {}),
        reason: "grant_revoked",
      },
    });
  }
}

// Ends an active package grant: it becomes revoked and releases its sources grant by grant, so an
// access another source still holds stays. The caller holds the package grant row lock.
export async function closeBundleGrant(
  trx: Transaction<DB>,
  row: BundleGrantRow,
  cause: ReleaseCause,
  ctx: SourcesContext,
): Promise<BundleGrantRow> {
  const grantIds = (await lockBundleGrants(trx, row.id)) ?? [];
  await lockEndingFailedGrants(trx, grantIds, ctx.requestedBy);
  // Every lock and change of the closing comes before its first audit record.
  const extensions = deferRecords(ctx.record);
  await cancelPendingBundleExtensions(trx, row, { ...ctx, record: extensions.record });
  const recordReleases = await prepareReleases(
    trx,
    grantIds.map((grantId) => ({ grantId, scope: { bundleGrantId: row.id }, cause })),
    { ...ctx, closeRedundantFailedLocally: true },
  );
  const closed = await trx
    .updateTable("bundle_grant")
    .set({ status: "revoked", revoked_at: ctx.now, revoke_reason: cause.reason })
    .where("id", "=", row.id)
    .returningAll()
    .executeTakeFirstOrThrow();
  await extensions.flush();
  const grants = (await recordReleases()).map(({ grantId, status }) => ({
    grantId: Number(grantId),
    status,
  }));
  const bundle = await loadBundle(trx, row.bundle_id);
  await ctx.record({
    action: AUDIT_ACTION.BUNDLE_GRANT_REVOKED,
    objectType: AUDIT_OBJECT_TYPE.BUNDLE_GRANT,
    objectId: Number(row.id),
    details: {
      bundleId: Number(bundle.id),
      bundleCode: bundle.code,
      bundleName: bundle.name,
      personId: Number(row.person_id),
      reason: cause.reason,
      ...(cause.comment !== undefined ? { comment: cause.comment } : {}),
      grants,
    },
  });
  return closed;
}

// Offboarding revokes every active package of the person; the grant transitions of the same
// offboarding release the sources. The caller holds the person row lock and records the events
// once the grants are locked too.
export async function revokeBundleGrantsForOffboarding(
  trx: Transaction<DB>,
  personId: string,
  now: Date,
) {
  const active = await trx
    .selectFrom("bundle_grant")
    .select("id")
    .where("person_id", "=", personId)
    .where("status", "=", "active")
    .orderBy("id")
    .forUpdate()
    .execute();
  if (active.length === 0) {
    return [];
  }
  return trx
    .updateTable("bundle_grant")
    .from("access_bundle")
    .set({ status: "revoked", revoked_at: now, revoke_reason: "offboarding" })
    .whereRef("access_bundle.id", "=", "bundle_grant.bundle_id")
    .where(
      "bundle_grant.id",
      "in",
      active.map((row) => row.id),
    )
    .returning([
      "bundle_grant.id",
      "bundle_grant.person_id",
      "access_bundle.id as bundle_id",
      "access_bundle.code as bundle_code",
      "access_bundle.name as bundle_name",
    ])
    .execute();
}

export interface BundleGrantOptions {
  clock?: Clock;
  correlationId?: string;
  logger?: AuditLogger;
  secretValues?: readonly string[];
  outbox: OutboxService;
  notify: ExtensionNotifier;
  systems?: readonly SystemConfig[];
}

function normalizeComment(comment: string | undefined): string | undefined {
  const trimmed = comment?.trim();
  return trimmed ? trimmed : undefined;
}

// An admin revokes a package with a comment; its holder gives it up. Like a grant revocation, a
// release blocked by a pending extension held by a concurrent decision waits for it and runs again.
export async function revokeBundleGrant(
  db: DopuskDatabase,
  actor: Actor | null,
  id: number,
  body: RevokeBundleGrantBody,
  options: BundleGrantOptions,
): Promise<BundleGrantSummary> {
  if (!actor) {
    throw new AppError("unauthenticated", "Authentication required");
  }
  if (actor.kind !== "user") {
    throw new AppError("forbidden", "User session required", { reason: "session_required" });
  }
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await revokeBundleGrantOnce(db, actor, String(id), body, options);
    } catch (error) {
      if (!(error instanceof ExtensionBusyError)) {
        throw error;
      }
      if (attempt >= MAX_EXTENSION_BUSY_ATTEMPTS) {
        throw new AppError("conflict", "A pending extension of the access is being decided");
      }
      await waitForExtensionHolders(db, error);
    }
  }
}

async function revokeBundleGrantOnce(
  db: DopuskDatabase,
  actor: UserActor,
  id: string,
  body: RevokeBundleGrantBody,
  options: BundleGrantOptions,
): Promise<BundleGrantSummary> {
  return auditedTransaction<BundleGrantSummary>(
    db,
    {
      actor,
      clock: options.clock,
      correlationId: options.correlationId,
      logger: options.logger,
      secretValues: options.secretValues,
    },
    async ({ trx, audit: record, clock }) => {
      const row = await trx
        .selectFrom("bundle_grant")
        .selectAll()
        .where("id", "=", id)
        .forUpdate()
        .executeTakeFirst();
      if (!row) {
        throw new AppError("not_found", "Access package grant not found");
      }
      const isHolder = row.person_id === String(actor.personId);
      const isAdmin = actor.role === "admin";
      if (!isAdmin && !isHolder) {
        throw new AppError("forbidden", "You do not have permission to revoke this package", {
          reason: "revoke_not_allowed",
        });
      }

      let reason: "given_up" | "manual";
      if (body.giveUp === true) {
        if (!isHolder) {
          throw new AppError("validation", "Only the holder can give up the package", {
            issues: [{ path: "giveUp", message: "Only the holder can give up the package" }],
          });
        }
        reason = "given_up";
      } else {
        if (!isAdmin) {
          throw new AppError("forbidden", "Holders must give up their own package", {
            reason: "give_up_only",
          });
        }
        reason = "manual";
      }
      const comment = normalizeComment(body.comment);
      if (reason === "manual" && comment === undefined) {
        throw new AppError("validation", "Comment is required for manual revocation", {
          issues: [{ path: "comment", message: "Comment is required" }],
        });
      }
      if (row.status !== "active") {
        throw new AppError("conflict", "The access package is no longer active", {
          reason: "bundle_grant_not_active",
        });
      }

      const receipts: AuditReceipt[] = [];
      const closed = await closeBundleGrant(
        trx,
        row,
        { reason, ...(comment !== undefined ? { comment } : {}) },
        {
          now: clock.now(),
          clock,
          record: async (input) => {
            const receipt = await record(input);
            receipts.push(receipt);
            return receipt;
          },
          outbox: options.outbox,
          requestedBy: actor.personId,
          notify: options.notify,
          systems: options.systems,
        },
      );
      const bundle = await loadBundle(trx, row.bundle_id);
      const [first, ...rest] = receipts;
      if (!first) {
        throw new AppError("internal", "Revocation recorded no audit event");
      }
      return { result: toSummary(closed, bundle), audits: [first, ...rest] };
    },
  );
}
