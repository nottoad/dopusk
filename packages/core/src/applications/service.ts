import {
  type ApplicationDetail,
  type ApplicationListQuery,
  type ApplicationListResponse,
  type ApplicationMatchQuery,
  type ApplicationMatchResponse,
  type ApplicationSummary,
  type AuditAction,
  type AuditObjectType,
  type BulkAssignApplicationBody,
  type BulkAssignApplicationResponse,
  type CatalogApplicationsResponse,
  type CreateApplicationBody,
  createApplicationBodySchema,
  DEFAULT_LIST_LIMIT,
  type DeleteApplicationResponse,
  MAX_LIST_LIMIT,
  type UpdateApplicationBody,
} from "@dopusk/contract";
import type { DB, DopuskDatabase } from "@dopusk/db";
import { type RawBuilder, type Selectable, sql, type Transaction } from "kysely";
import type { Actor } from "../actor";
import {
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
  type AuditDetails,
  type AuditLogger,
  auditedTransaction,
  type RecordAuditInput,
} from "../audit";
import { requireAdmin, requireAuth } from "../auth";
import { ownedByFilter, requestableFilter } from "../catalog/read";
import type { Clock } from "../clock";
import { AppError } from "../errors";
import { resolveImportApplication } from "./match";

type ApplicationRow = Selectable<DB["application"]>;
type ApplicationDb = DopuskDatabase | Transaction<DB>;

const APPLICATION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function invalid(path: string, message: string): AppError {
  return new AppError("validation", "Invalid application", { issues: [{ path, message }] });
}

function applicationNotFound(): AppError {
  return new AppError("not_found", "Application not found");
}

// A path parameter or a reference names no application when it is not a UUID.
function applicationKey(id: string): string {
  const normalized = id.trim().toLowerCase();
  if (!APPLICATION_UUID.test(normalized)) throw applicationNotFound();
  return normalized;
}

type ApplicationFields = Pick<ApplicationRow, "slug" | "name" | "mark" | "description">;

function applicationFields(input: unknown): ApplicationFields {
  const parsed = createApplicationBodySchema.safeParse(input);
  if (!parsed.success) {
    throw new AppError("validation", "Invalid application", {
      issues: parsed.error.issues.map((issue) => ({
        path: issue.path.map(String).join(".") || "root",
        message: issue.message,
      })),
    });
  }
  const { slug, name, mark, description } = parsed.data;
  return { slug, name, mark: mark ?? null, description: description ?? null };
}

function entitlementIds(values: readonly number[]): string[] {
  if (values.length === 0) throw invalid("entitlementIds", "entitlements_required");
  if (!values.every((value) => Number.isSafeInteger(value) && value > 0)) {
    throw new AppError("validation", "Invalid entitlement id", {
      issues: [{ path: "entitlementIds", message: "Expected a positive integer" }],
    });
  }
  return [...new Set(values)].sort((a, b) => a - b).map(String);
}

function isUniqueViolation(error: unknown, constraint: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "23505" &&
    "constraint" in error &&
    error.constraint === constraint
  );
}

function rethrowApplicationViolation(error: unknown): never {
  if (isUniqueViolation(error, "application_slug_key")) {
    throw invalid("slug", "application_slug_taken");
  }
  throw error;
}

export interface ApplicationOptions {
  clock?: Clock;
  correlationId?: string;
  logger?: AuditLogger;
  secretValues?: readonly string[];
}

const SUMMARY_COLUMNS = [
  "application.id",
  "application.slug",
  "application.name",
  "application.mark",
] as const;

const APPLICATION_COLUMNS = [
  ...SUMMARY_COLUMNS,
  "application.description",
  "application.created_at",
  "application.updated_at",
] as const;

function directory(db: ApplicationDb) {
  return db.selectFrom("application").select((eb) => [
    ...APPLICATION_COLUMNS,
    eb
      .selectFrom("entitlement")
      .select((count) => count.fn.countAll<string>().as("entitlements_count"))
      .whereRef("entitlement.application_id", "=", "application.id")
      .as("entitlements_count"),
  ]);
}

function toApplicationSummary(
  row: Pick<ApplicationRow, "id" | "slug" | "name" | "mark">,
): ApplicationSummary {
  return { id: row.id, slug: row.slug, name: row.name, mark: row.mark };
}

function applicationSnapshot(row: ApplicationFields): Record<string, unknown> {
  return { slug: row.slug, name: row.name, mark: row.mark, description: row.description };
}

function toApplicationDetail(
  row: ApplicationRow & { entitlements_count: string | null },
): ApplicationDetail {
  return {
    ...toApplicationSummary(row),
    ...(row.description !== null ? { description: row.description } : {}),
    entitlementsCount: Number(row.entitlements_count ?? 0),
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

function applicationAudit(
  action: Extract<AuditAction, `application.${string}`>,
  details: AuditDetails,
  objectId?: number,
): RecordAuditInput {
  const objectType: AuditObjectType =
    action === AUDIT_ACTION.APPLICATION_ASSIGNED
      ? AUDIT_OBJECT_TYPE.ENTITLEMENT
      : AUDIT_OBJECT_TYPE.APPLICATION;
  return {
    action,
    objectType,
    ...(objectId !== undefined ? { objectId } : {}),
    details,
  };
}

interface ApplicationCursor {
  name: string;
  id: string;
}

function encodeCursor(cursor: ApplicationCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

function decodeCursor(raw: string): ApplicationCursor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw invalid("cursor", "Invalid pagination cursor");
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("name" in parsed) ||
    !("id" in parsed) ||
    typeof parsed.name !== "string" ||
    parsed.name.includes("\0") ||
    typeof parsed.id !== "string" ||
    !APPLICATION_UUID.test(parsed.id)
  ) {
    throw invalid("cursor", "Invalid pagination cursor");
  }
  return { name: parsed.name, id: parsed.id };
}

function searchExpression(q: string): RawBuilder<boolean> {
  if (q.includes("\0")) {
    throw new AppError("validation", "Invalid search query", {
      issues: [{ path: "q", message: "Must not contain NUL bytes" }],
    });
  }
  const pattern = `%${q.replace(/[\\%_]/g, "\\$&")}%`;
  const conditions = ["name", "slug", "description"].map(
    (column) =>
      sql<boolean>`${sql.ref(`application.${column}`)} collate "und-x-icu" ilike ${pattern}`,
  );
  return sql<boolean>`(${sql.join(conditions, sql` or `)})`;
}

function afterCursor(cursor: ApplicationCursor): RawBuilder<boolean> {
  return sql<boolean>`(${sql.ref("application.name")}, ${sql.ref("application.id")}) > (${cursor.name}::text, ${cursor.id}::uuid)`;
}

// Signed-in callers filter the catalog by application, so the summaries carry no counts
// and list only systems where the caller can see at least one entitlement of the application.
export async function listCatalogApplications(
  db: DopuskDatabase,
  actor: Actor | null,
): Promise<CatalogApplicationsResponse> {
  const authed = requireAuth(actor);
  const isAdmin = authed.kind === "user" && authed.role === "admin";
  const ownerPersonId = authed.kind === "user" && !isAdmin ? String(authed.personId) : null;
  const rows = await db
    .with("visible_system", (qb) => {
      let query = qb
        .selectFrom("entitlement")
        .innerJoin("target_system", "target_system.id", "entitlement.system_id")
        .select(["entitlement.application_id", "target_system.code as system_code"])
        .distinct()
        .where("entitlement.application_id", "is not", null);
      if (!isAdmin) {
        query = query.where((eb) =>
          ownerPersonId === null
            ? requestableFilter(eb)
            : eb.or([requestableFilter(eb), ownedByFilter(eb, ownerPersonId)]),
        );
      }
      return query;
    })
    .selectFrom("application")
    .leftJoin("visible_system", "visible_system.application_id", "application.id")
    .select([
      ...SUMMARY_COLUMNS,
      sql<
        string[]
      >`coalesce(array_agg(${sql.ref("visible_system.system_code")} order by ${sql.ref("visible_system.system_code")}) filter (where ${sql.ref("visible_system.system_code")} is not null), '{}'::text[])`.as(
        "system_codes",
      ),
    ])
    .groupBy(SUMMARY_COLUMNS)
    .orderBy("application.name", "asc")
    .orderBy("application.id", "asc")
    .execute();
  return {
    items: rows.map((row) => ({
      ...toApplicationSummary(row),
      systemCodes: row.system_codes,
    })),
  };
}

export async function matchImportApplication(
  db: DopuskDatabase,
  actor: Actor | null,
  input: ApplicationMatchQuery,
): Promise<ApplicationMatchResponse> {
  requireAdmin(actor);
  const rows = await db
    .selectFrom("application")
    .select(SUMMARY_COLUMNS)
    .orderBy("application.name", "asc")
    .orderBy("application.id", "asc")
    .execute();
  const id = resolveImportApplication({
    name: input.name,
    path: input.path,
    existingApplications: rows,
  });
  const application = rows.find((row) => row.id === id);
  return { application: application ? toApplicationSummary(application) : null };
}

export async function listApplications(
  db: DopuskDatabase,
  actor: Actor | null,
  query: ApplicationListQuery,
): Promise<ApplicationListResponse> {
  requireAdmin(actor);
  const limit = Math.min(Math.max(1, query.limit ?? DEFAULT_LIST_LIMIT), MAX_LIST_LIMIT);
  const cursor = query.cursor === undefined ? undefined : decodeCursor(query.cursor);

  let builder = directory(db);
  if (query.q !== undefined) builder = builder.where(searchExpression(query.q));
  if (cursor) builder = builder.where(afterCursor(cursor));

  const rows = await builder
    .orderBy("application.name", "asc")
    .orderBy("application.id", "asc")
    .limit(limit + 1)
    .execute();
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const last = page.at(-1);
  return {
    items: page.map(toApplicationDetail),
    nextCursor: hasMore && last ? encodeCursor({ name: last.name, id: last.id }) : null,
  };
}

export async function getApplication(
  db: DopuskDatabase,
  actor: Actor | null,
  id: string,
): Promise<ApplicationDetail> {
  requireAdmin(actor);
  const row = await directory(db)
    .where("application.id", "=", applicationKey(id))
    .executeTakeFirst();
  if (!row) throw applicationNotFound();
  return toApplicationDetail(row);
}

export async function createApplication(
  db: DopuskDatabase,
  actor: Actor | null,
  input: CreateApplicationBody,
  options: ApplicationOptions = {},
): Promise<ApplicationDetail> {
  const admin = requireAdmin(actor);
  const fields = applicationFields(input);
  return auditedTransaction(db, { ...options, actor: admin }, async ({ trx, audit, clock }) => {
    const now = clock.now();
    let inserted: ApplicationRow;
    try {
      inserted = await trx
        .insertInto("application")
        .values({ ...fields, created_at: now, updated_at: now })
        .returningAll()
        .executeTakeFirstOrThrow();
    } catch (error) {
      rethrowApplicationViolation(error);
    }
    const row = await directory(trx)
      .where("application.id", "=", inserted.id)
      .executeTakeFirstOrThrow();
    const receipt = await audit(
      applicationAudit(AUDIT_ACTION.APPLICATION_CREATED, {
        applicationId: inserted.id,
        before: null,
        after: applicationSnapshot(inserted),
      }),
    );
    return { result: toApplicationDetail(row), audit: receipt };
  });
}

export async function updateApplication(
  db: DopuskDatabase,
  actor: Actor | null,
  id: string,
  input: UpdateApplicationBody,
  options: ApplicationOptions = {},
): Promise<ApplicationDetail> {
  const admin = requireAdmin(actor);
  const applicationId = applicationKey(id);
  return auditedTransaction(db, { ...options, actor: admin }, async ({ trx, audit, clock }) => {
    const current = await trx
      .selectFrom("application")
      .selectAll()
      .where("id", "=", applicationId)
      .forUpdate()
      .executeTakeFirst();
    if (!current) throw applicationNotFound();
    const untouched =
      input.slug === undefined &&
      input.name === undefined &&
      input.mark === undefined &&
      input.description === undefined;
    if (untouched) throw invalid("root", "application_update_empty");
    const fields = applicationFields({
      slug: input.slug ?? current.slug,
      name: input.name ?? current.name,
      mark: input.mark === undefined ? current.mark : input.mark,
      description: input.description === undefined ? current.description : input.description,
    });
    let updated: ApplicationRow;
    try {
      updated = await trx
        .updateTable("application")
        .set({ ...fields, updated_at: clock.now() })
        .where("id", "=", applicationId)
        .returningAll()
        .executeTakeFirstOrThrow();
    } catch (error) {
      rethrowApplicationViolation(error);
    }
    const row = await directory(trx)
      .where("application.id", "=", applicationId)
      .executeTakeFirstOrThrow();
    const receipt = await audit(
      applicationAudit(AUDIT_ACTION.APPLICATION_UPDATED, {
        applicationId,
        before: applicationSnapshot(current),
        after: applicationSnapshot(updated),
      }),
    );
    return { result: toApplicationDetail(row), audit: receipt };
  });
}

export async function deleteApplication(
  db: DopuskDatabase,
  actor: Actor | null,
  id: string,
  options: ApplicationOptions = {},
): Promise<DeleteApplicationResponse> {
  const admin = requireAdmin(actor);
  const applicationId = applicationKey(id);
  return auditedTransaction(db, { ...options, actor: admin }, async ({ trx, audit }) => {
    const current = await trx
      .selectFrom("application")
      .selectAll()
      .where("id", "=", applicationId)
      .forUpdate()
      .executeTakeFirst();
    if (!current) throw applicationNotFound();
    // Same lock order as assignEntitlementsApplication, so a concurrent assignment waits
    // instead of deadlocking with the detach.
    const linked = await trx
      .selectFrom("entitlement")
      .select("id")
      .where("application_id", "=", applicationId)
      .orderBy("id")
      .forUpdate()
      .execute();
    if (linked.length > 0) {
      await trx
        .updateTable("entitlement")
        .set({ revision: (eb) => eb("revision", "+", 1) })
        .where("application_id", "=", applicationId)
        .execute();
    }
    // The foreign key detaches the access items.
    await trx.deleteFrom("application").where("id", "=", applicationId).execute();
    const receipt = await audit(
      applicationAudit(AUDIT_ACTION.APPLICATION_DELETED, {
        applicationId,
        before: applicationSnapshot(current),
        after: null,
        detachedEntitlementIds: linked.map((row) => Number(row.id)),
      }),
    );
    return {
      result: { deleted: true, id: applicationId, detachedEntitlements: linked.length },
      audit: receipt,
    };
  });
}

export async function assignEntitlementsApplication(
  db: DopuskDatabase,
  actor: Actor | null,
  input: BulkAssignApplicationBody,
  options: ApplicationOptions = {},
): Promise<BulkAssignApplicationResponse> {
  const admin = requireAdmin(actor);
  const ids = entitlementIds(input.entitlementIds);
  const requested = input.applicationId === null ? null : applicationKey(input.applicationId);
  return auditedTransaction(db, { ...options, actor: admin }, async ({ trx, audit }) => {
    // A key share makes a concurrent delete or rename wait for this assignment, and reports
    // a deleted application as missing instead of failing the reference check.
    const application =
      requested === null
        ? undefined
        : await trx
            .selectFrom("application")
            .select(["id", "slug"])
            .where("id", "=", requested)
            .forKeyShare()
            .executeTakeFirst();
    if (requested !== null && !application) throw applicationNotFound();
    const target = application?.id ?? null;
    const locked = await trx
      .selectFrom("entitlement")
      .select(["id", "application_id"])
      .where("id", "in", ids)
      .orderBy("id")
      .forUpdate()
      .execute();
    if (locked.length !== ids.length) throw new AppError("not_found", "Entitlement not found");
    const changes = locked.flatMap((row) =>
      row.application_id === target
        ? []
        : [{ id: Number(row.id), previousApplicationId: row.application_id }],
    );
    if (changes.length > 0) {
      await trx
        .updateTable("entitlement")
        .set({ application_id: target, revision: (eb) => eb("revision", "+", 1) })
        .where(
          "id",
          "in",
          changes.map((change) => String(change.id)),
        )
        .execute();
    }
    const details: AuditDetails = {
      applicationAction: target === null ? "unassigned" : "assigned",
      applicationId: target,
      ...(application ? { applicationSlug: application.slug } : {}),
      entitlements: changes,
    };
    const receipt = await audit(
      applicationAudit(
        AUDIT_ACTION.APPLICATION_ASSIGNED,
        details,
        ids.length === 1 ? Number(ids[0]) : undefined,
      ),
    );
    return {
      result: { entitlementIds: ids.map(Number), applicationId: target, changed: changes.length },
      audit: receipt,
    };
  });
}
