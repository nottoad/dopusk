import type { SystemConfig } from "@dopusk/config";
import {
  type AdminBundle,
  type CreateBundleBody,
  createBundleBodySchema,
  type DeleteBundleResponse,
  externalRefSchema,
  type RetireBundleResponse,
  type RevisionBody,
  type UpdateBundleBody,
} from "@dopusk/contract";
import type { DB, DopuskDatabase } from "@dopusk/db";
import type { Transaction } from "kysely";
import type { Actor } from "../actor";
import {
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
  type AuditedTransactionOptions,
  type AuditLogger,
  auditedTransaction,
} from "../audit";
import { requireAdmin, type UserActor } from "../auth";
import { resolveRequestedLevel } from "../catalog/levels";
import { recalculateRequestStatuses } from "../catalog/request-status";
import type { Clock } from "../clock";
import { findSystemConnection, getConnectorSchema } from "../connector-schemas";
import { AppError, type ValidationIssue } from "../errors";
import { adminBundleRecord, type BundleRow, bundleNotFound } from "./read";

export interface BundleCatalogOptions {
  clock?: Clock;
  correlationId?: string;
  logger?: AuditLogger;
  secretValues?: readonly string[];
  systems?: readonly SystemConfig[];
}

type BundleItemInput = CreateBundleBody["items"][number];

interface BundleItem {
  entitlementId: string;
  level: string | null;
}

const UNIQUE_CODE_CONSTRAINT = "access_bundle_code_key";

function auditOptions(admin: UserActor, options: BundleCatalogOptions): AuditedTransactionOptions {
  return {
    actor: admin,
    clock: options.clock,
    correlationId: options.correlationId,
    logger: options.logger,
    secretValues: options.secretValues,
  };
}

function invalid(issues: ValidationIssue[], conflict = false): AppError {
  return new AppError("validation", "Invalid access package", {
    issues,
    ...(conflict ? { reason: "bundle_level_conflict" as const } : {}),
  });
}

function rethrowCodeTaken(error: unknown): never {
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "23505" &&
    "constraint" in error &&
    error.constraint === UNIQUE_CODE_CONSTRAINT
  ) {
    throw invalid([{ path: "code", message: "Code already exists" }]);
  }
  throw error;
}

function staleRevision(currentRevision: number): AppError {
  return new AppError("conflict", "Access package revision conflict", {
    reason: "stale_revision",
    currentRevision,
  });
}

// A change of the package keeps its key, so requests and grants that reference it (and key-share
// lock it) do not wait for the change; only a delete takes the full lock.
async function lockBundle(
  trx: Transaction<DB>,
  id: number,
  mode: "change" | "delete" = "change",
): Promise<BundleRow> {
  const query = trx.selectFrom("access_bundle").selectAll().where("id", "=", String(id));
  const row = await (mode === "delete"
    ? query.forUpdate()
    : query.forNoKeyUpdate()
  ).executeTakeFirst();
  if (!row) {
    throw bundleNotFound();
  }
  return row;
}

function rankOf(ladder: readonly string[], level: string | null): number {
  return level === null ? -1 : ladder.indexOf(level);
}

// The items of a package: each access item exists and is not retired, once per package, at a level
// its catalog range allows, and, where the connector nests objects, never below the level the
// package gives on a parent object. The access items stay share-locked, so a concurrent delete or
// retirement waits for the package to commit.
async function validateItems(
  trx: Transaction<DB>,
  items: readonly BundleItemInput[],
  systems: readonly SystemConfig[] | undefined,
): Promise<BundleItem[]> {
  const ids = [...new Set(items.map((item) => item.entitlementId))].sort((a, b) => a - b);
  const rows = await trx
    .selectFrom("entitlement")
    .innerJoin("target_system", "target_system.id", "entitlement.system_id")
    .select([
      "entitlement.id",
      "entitlement.system_id",
      "entitlement.external_ref",
      "entitlement.retired_at",
      "target_system.code as system_code",
      "target_system.connector_type",
    ])
    .where(
      "entitlement.id",
      "in",
      ids.map((id) => String(id)),
    )
    .orderBy("entitlement.id")
    .forShare("entitlement")
    .execute();
  const byId = new Map(rows.map((row) => [row.id, row]));

  const issues: ValidationIssue[] = [];
  const seen = new Set<string>();
  const accepted: { index: number; row: (typeof rows)[number]; level: string | null }[] = [];
  for (const [index, item] of items.entries()) {
    const path = `items.${index}`;
    const row = byId.get(String(item.entitlementId));
    if (!row) {
      issues.push({ path: `${path}.entitlementId`, message: "Access not found" });
      continue;
    }
    if (row.retired_at !== null) {
      issues.push({ path: `${path}.entitlementId`, message: "retired" });
      continue;
    }
    if (seen.has(row.id)) {
      issues.push({ path: `${path}.entitlementId`, message: "Access is already in the package" });
      continue;
    }
    seen.add(row.id);
    const connection = findSystemConnection(systems, row.system_code, row.connector_type);
    if (resolveRequestedLevel(row, item.level, connection) === undefined) {
      issues.push({ path: `${path}.level`, message: "level_not_allowed" });
      continue;
    }
    accepted.push({ index, row, level: item.level ?? null });
  }
  if (issues.length > 0) {
    throw invalid(issues);
  }

  const conflicts: ValidationIssue[] = [];
  for (const child of accepted) {
    const connection = findSystemConnection(
      systems,
      child.row.system_code,
      child.row.connector_type,
    );
    const schema = getConnectorSchema(child.row.connector_type, connection);
    const ref = externalRefSchema.safeParse(child.row.external_ref);
    if (!schema?.ancestors || !schema.levels || !ref.success) {
      continue;
    }
    const ancestors = schema.ancestors(ref.data.object);
    const ladder = schema.levels(ref.data.object) ?? [];
    const childRank = rankOf(ladder, child.level ?? ref.data.level ?? null);
    const below = accepted.some((parent) => {
      const parentRef = externalRefSchema.safeParse(parent.row.external_ref);
      return (
        parent.row.system_id === child.row.system_id &&
        parentRef.success &&
        ancestors.includes(parentRef.data.object) &&
        rankOf(ladder, parent.level ?? parentRef.data.level ?? null) > childRank
      );
    });
    if (below) {
      conflicts.push({ path: `items.${child.index}.level`, message: "bundle_level_conflict" });
    }
  }
  if (conflicts.length > 0) {
    throw invalid(conflicts, true);
  }
  return accepted.map(({ row, level }) => ({ entitlementId: row.id, level }));
}

function parseBody(input: unknown): CreateBundleBody {
  const parsed = createBundleBodySchema.safeParse(input);
  if (!parsed.success) {
    throw invalid(
      parsed.error.issues.map((issue) => ({
        path: issue.path.map(String).join(".") || "root",
        message: issue.message,
      })),
    );
  }
  return parsed.data;
}

async function replaceItems(
  trx: Transaction<DB>,
  bundleId: string,
  items: readonly BundleItem[],
): Promise<void> {
  await trx.deleteFrom("access_bundle_item").where("bundle_id", "=", bundleId).execute();
  await trx
    .insertInto("access_bundle_item")
    .values(
      items.map((item) => ({
        bundle_id: bundleId,
        entitlement_id: item.entitlementId,
        level: item.level,
      })),
    )
    .execute();
}

async function loadItems(trx: Transaction<DB>, bundleId: string): Promise<BundleItem[]> {
  const rows = await trx
    .selectFrom("access_bundle_item")
    .select(["entitlement_id", "level"])
    .where("bundle_id", "=", bundleId)
    .orderBy("entitlement_id")
    .execute();
  return rows.map((row) => ({ entitlementId: row.entitlement_id, level: row.level }));
}

function snapshot(row: BundleRow, items: readonly BundleItem[]): Record<string, unknown> {
  return {
    code: row.code,
    name: row.name,
    description: row.description,
    details: row.details,
    isRequestable: row.is_requestable,
    retiredAt: row.retired_at === null ? null : row.retired_at.toISOString(),
    items: items.map((item) => ({ entitlementId: Number(item.entitlementId), level: item.level })),
  };
}

export async function createBundle(
  db: DopuskDatabase,
  actor: Actor | null,
  input: CreateBundleBody,
  options: BundleCatalogOptions = {},
): Promise<AdminBundle> {
  const admin = requireAdmin(actor);
  const body = parseBody(input);
  return auditedTransaction(db, auditOptions(admin, options), async ({ trx, audit, clock }) => {
    const items = await validateItems(trx, body.items, options.systems);
    let row: BundleRow;
    try {
      row = await trx
        .insertInto("access_bundle")
        .values({
          code: body.code,
          name: body.name,
          description: body.description ?? null,
          details: body.details ?? null,
          is_requestable: body.isRequestable,
          created_at: clock.now(),
        })
        .returningAll()
        .executeTakeFirstOrThrow();
    } catch (error) {
      rethrowCodeTaken(error);
    }
    await replaceItems(trx, row.id, items);
    const record = await adminBundleRecord(trx, row);
    const receipt = await audit({
      action: AUDIT_ACTION.BUNDLE_CREATED,
      objectType: AUDIT_OBJECT_TYPE.ACCESS_BUNDLE,
      objectId: Number(row.id),
      details: { revision: row.revision, before: null, after: snapshot(row, items) },
    });
    return { result: record, audit: receipt };
  });
}

export async function updateBundle(
  db: DopuskDatabase,
  actor: Actor | null,
  id: number,
  input: UpdateBundleBody,
  options: BundleCatalogOptions = {},
): Promise<AdminBundle> {
  const admin = requireAdmin(actor);
  return auditedTransaction(db, auditOptions(admin, options), async ({ trx, audit }) => {
    const current = await lockBundle(trx, id);
    if (input.revision !== current.revision) {
      throw staleRevision(current.revision);
    }
    const before = await loadItems(trx, current.id);
    const description = input.description === undefined ? current.description : input.description;
    const details = input.details === undefined ? current.details : input.details;
    const body = parseBody({
      code: input.code ?? current.code,
      name: input.name ?? current.name,
      ...(description !== null ? { description } : {}),
      ...(details !== null ? { details } : {}),
      isRequestable: input.isRequestable ?? current.is_requestable,
      items:
        input.items ??
        before.map((item) => ({
          entitlementId: Number(item.entitlementId),
          ...(item.level !== null ? { level: item.level } : {}),
        })),
    });
    const items =
      input.items === undefined ? before : await validateItems(trx, body.items, options.systems);
    let updated: BundleRow;
    try {
      updated = await trx
        .updateTable("access_bundle")
        .set({
          code: body.code,
          name: body.name,
          description: body.description ?? null,
          details: body.details ?? null,
          is_requestable: body.isRequestable,
          revision: current.revision + 1,
        })
        .where("id", "=", current.id)
        .returningAll()
        .executeTakeFirstOrThrow();
    } catch (error) {
      rethrowCodeTaken(error);
    }
    if (input.items !== undefined) {
      await replaceItems(trx, current.id, items);
    }
    const record = await adminBundleRecord(trx, updated);
    const receipt = await audit({
      action: AUDIT_ACTION.BUNDLE_CHANGED,
      objectType: AUDIT_OBJECT_TYPE.ACCESS_BUNDLE,
      objectId: Number(updated.id),
      details: {
        revision: updated.revision,
        before: snapshot(current, before),
        after: snapshot(updated, items),
      },
    });
    return { result: record, audit: receipt };
  });
}

// Retiring closes the package for new requests: pending items of requests for it are cancelled,
// while packages already granted stay.
export async function retireBundle(
  db: DopuskDatabase,
  actor: Actor | null,
  id: number,
  input: RevisionBody,
  options: BundleCatalogOptions = {},
): Promise<RetireBundleResponse> {
  const admin = requireAdmin(actor);
  return auditedTransaction(db, auditOptions(admin, options), async ({ trx, audit, clock }) => {
    const now = clock.now();
    const current = await lockBundle(trx, id);
    if (input.revision !== current.revision) {
      throw staleRevision(current.revision);
    }
    if (current.retired_at !== null) {
      throw new AppError("conflict", "Access package is already retired", {
        reason: "already_retired",
      });
    }
    const updated = await trx
      .updateTable("access_bundle")
      .set({ retired_at: now, revision: current.revision + 1 })
      .where("id", "=", current.id)
      .returningAll()
      .executeTakeFirstOrThrow();
    // Requests before their items, the order a decision takes them in.
    await trx
      .selectFrom("request")
      .select("id")
      .where("bundle_id", "=", current.id)
      .orderBy("id")
      .forUpdate()
      .execute();
    const cancelled = await trx
      .updateTable("request_item")
      .set({ status: "cancelled", cancel_reason: "retired" })
      .where("status", "=", "pending")
      .where("request_id", "in", (eb) =>
        eb.selectFrom("request").select("request.id").where("request.bundle_id", "=", current.id),
      )
      .returning(["id", "request_id"])
      .execute();
    await recalculateRequestStatuses(
      trx,
      cancelled.map((item) => item.request_id),
      now,
    );
    const items = await loadItems(trx, current.id);
    const record = await adminBundleRecord(trx, updated);
    const receipt = await audit({
      action: AUDIT_ACTION.BUNDLE_RETIRED,
      objectType: AUDIT_OBJECT_TYPE.ACCESS_BUNDLE,
      objectId: Number(updated.id),
      details: {
        revision: updated.revision,
        before: snapshot(current, items),
        after: snapshot(updated, items),
        cancelledItems: cancelled.length,
      },
    });
    return { result: { ...record, cancelledItems: cancelled.length }, audit: receipt };
  });
}

export async function restoreBundle(
  db: DopuskDatabase,
  actor: Actor | null,
  id: number,
  input: RevisionBody,
  options: BundleCatalogOptions = {},
): Promise<AdminBundle> {
  const admin = requireAdmin(actor);
  return auditedTransaction(db, auditOptions(admin, options), async ({ trx, audit }) => {
    const current = await lockBundle(trx, id);
    if (input.revision !== current.revision) {
      throw staleRevision(current.revision);
    }
    if (current.retired_at === null) {
      throw new AppError("conflict", "Access package is not retired", { reason: "not_retired" });
    }
    const updated = await trx
      .updateTable("access_bundle")
      .set({ retired_at: null, revision: current.revision + 1 })
      .where("id", "=", current.id)
      .returningAll()
      .executeTakeFirstOrThrow();
    const items = await loadItems(trx, current.id);
    const record = await adminBundleRecord(trx, updated);
    const receipt = await audit({
      action: AUDIT_ACTION.BUNDLE_RESTORED,
      objectType: AUDIT_OBJECT_TYPE.ACCESS_BUNDLE,
      objectId: Number(updated.id),
      details: {
        revision: updated.revision,
        before: snapshot(current, items),
        after: snapshot(updated, items),
      },
    });
    return { result: record, audit: receipt };
  });
}

// Only a package nobody requested or held can go; one with history is retired instead.
export async function deleteBundle(
  db: DopuskDatabase,
  actor: Actor | null,
  id: number,
  options: BundleCatalogOptions = {},
): Promise<DeleteBundleResponse> {
  const admin = requireAdmin(actor);
  return auditedTransaction(db, auditOptions(admin, options), async ({ trx, audit }) => {
    const current = await lockBundle(trx, id, "delete");
    const [request, grant] = await Promise.all([
      trx
        .selectFrom("request")
        .select("id")
        .where("bundle_id", "=", current.id)
        .limit(1)
        .executeTakeFirst(),
      trx
        .selectFrom("bundle_grant")
        .select("id")
        .where("bundle_id", "=", current.id)
        .limit(1)
        .executeTakeFirst(),
    ]);
    if (request || grant) {
      throw new AppError("conflict", "Access package has requests or grants", {
        reason: "bundle_has_history",
      });
    }
    const items = await loadItems(trx, current.id);
    await trx.deleteFrom("access_bundle").where("id", "=", current.id).execute();
    const receipt = await audit({
      action: AUDIT_ACTION.BUNDLE_DELETED,
      objectType: AUDIT_OBJECT_TYPE.ACCESS_BUNDLE,
      objectId: Number(current.id),
      details: { revision: current.revision, before: snapshot(current, items), after: null },
    });
    return { result: { deleted: true, id: Number(current.id) }, audit: receipt };
  });
}
