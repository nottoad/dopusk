import { DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT } from "@dopusk/contract";
import type { DopuskDatabase, Entitlement, Generated, Timestamp } from "@dopusk/db";
import { type RawBuilder, type Selectable, sql } from "kysely";
import type { Actor } from "../actor";
import {
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
  type AuditDetails,
  type AuditLogger,
  auditedTransaction,
  type RecordAuditInput,
} from "../audit";
import { requireAdmin } from "../auth";
import type { Clock } from "../clock";
import { AppError } from "../errors";
import type { ListPage } from "../list";

// TEMP(Part 2: use the generated table types once kysely-codegen runs for migration 029, #81)
interface ApplicationTable {
  id: Generated<string>;
  slug: string;
  name: string;
  mark: string | null;
  description: string | null;
  created_at: Generated<Timestamp>;
  updated_at: Generated<Timestamp>;
}

type ApplicationTables = {
  application: ApplicationTable;
  entitlement: Entitlement & { application_id: string | null };
};

type ApplicationRow = Selectable<ApplicationTable>;

const applicationTables = (db: DopuskDatabase) => db.$extendTables<ApplicationTables>();
type ApplicationDb = ReturnType<typeof applicationTables>;

interface ApplicationListRow {
  id: string;
  slug: string;
  name: string;
  mark: string | null;
  description: string | null;
  created_at: Date;
  updated_at: Date;
  entitlements_count: string | null;
}

// TEMP(Part 2: replace with the contract types once @dopusk/contract exports
// schemas/applications, #81)
export interface ApplicationSummary {
  id: string;
  slug: string;
  name: string;
  mark: string | null;
}

export interface ApplicationDetail extends ApplicationSummary {
  description?: string;
  entitlementsCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface CreateApplicationBody {
  slug: string;
  name: string;
  mark?: string | null;
  description?: string | null;
}

export interface UpdateApplicationBody {
  slug?: string;
  name?: string;
  mark?: string | null;
  description?: string | null;
}

export interface BulkAssignApplicationBody {
  entitlementIds: number[];
  applicationId: string | null;
}

export interface BulkAssignApplicationResponse {
  entitlementIds: number[];
  applicationId: string | null;
  changed: number;
}

export interface DeleteApplicationResponse {
  deleted: true;
  id: string;
  detachedEntitlements: number;
}

export interface ApplicationListQuery {
  limit?: number | undefined;
  cursor?: string | undefined;
  q?: string | undefined;
}

export type ApplicationListResponse = ListPage<ApplicationDetail>;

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

// TEMP(Part 2: replace with the contract schemas once @dopusk/contract exports
// schemas/applications, #81)
const CONTROL_CHARACTER = /\p{Cc}/u;
const APPLICATION_TOKEN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

function validText(value: string, lineBreaks: boolean): boolean {
  for (const character of value) {
    if (
      CONTROL_CHARACTER.test(character) &&
      !(lineBreaks && (character === "\t" || character === "\n"))
    ) {
      return false;
    }
  }
  return true;
}

type ApplicationFields = Pick<ApplicationRow, "slug" | "name" | "mark" | "description">;
type ApplicationFieldsInput = Partial<CreateApplicationBody>;

function applicationSlug(value: string): string {
  if (value.length > 64 || !APPLICATION_TOKEN.test(value)) {
    throw invalid("slug", "invalid_application_slug");
  }
  return value;
}

function applicationName(value: string): string {
  const name = value.trim();
  if (name.length < 1 || name.length > 120 || !validText(name, false)) {
    throw invalid("name", "invalid_application_name");
  }
  return name;
}

function applicationMark(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  if (value.length > 32 || !APPLICATION_TOKEN.test(value)) {
    throw invalid("mark", "invalid_application_mark");
  }
  return value;
}

function applicationDescription(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  if (value.length > 1000 || !validText(value, true)) {
    throw invalid("description", "invalid_application_description");
  }
  return value;
}

function applicationFields(
  input: ApplicationFieldsInput,
  current?: ApplicationFields,
): ApplicationFields {
  if (current === undefined) {
    return {
      slug: applicationSlug(input.slug ?? ""),
      name: applicationName(input.name ?? ""),
      mark: applicationMark(input.mark),
      description: applicationDescription(input.description),
    };
  }
  const untouched =
    input.slug === undefined &&
    input.name === undefined &&
    input.mark === undefined &&
    input.description === undefined;
  if (untouched) throw invalid("root", "application_update_empty");
  return {
    slug: input.slug === undefined ? current.slug : applicationSlug(input.slug),
    name: input.name === undefined ? current.name : applicationName(input.name),
    mark: input.mark === undefined ? current.mark : applicationMark(input.mark),
    description:
      input.description === undefined
        ? current.description
        : applicationDescription(input.description),
  };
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

const APPLICATION_COLUMNS = [
  "application.id",
  "application.slug",
  "application.name",
  "application.mark",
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

function applicationSnapshot(row: ApplicationRow) {
  return { slug: row.slug, name: row.name, mark: row.mark, description: row.description };
}

function toApplicationDetail(row: ApplicationListRow): ApplicationDetail {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    mark: row.mark,
    ...(row.description !== null ? { description: row.description } : {}),
    entitlementsCount: Number(row.entitlements_count ?? 0),
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

type ApplicationAction = "assigned" | "created" | "deleted" | "unassigned" | "updated";

// TEMP(Part 2: add application audit actions/object type and rejection reasons, #81)
function applicationAudit(
  applicationAction: ApplicationAction,
  details: AuditDetails,
): RecordAuditInput {
  return {
    action: AUDIT_ACTION.CATALOG_CHANGED,
    objectType: AUDIT_OBJECT_TYPE.ENTITLEMENT,
    details: { applicationAction, ...details },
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

export async function listApplications(
  db: DopuskDatabase,
  actor: Actor | null,
  query: ApplicationListQuery,
): Promise<ApplicationListResponse> {
  requireAdmin(actor);
  const limit = Math.min(Math.max(1, query.limit ?? DEFAULT_LIST_LIMIT), MAX_LIST_LIMIT);
  const cursor = query.cursor === undefined ? undefined : decodeCursor(query.cursor);

  let builder = directory(applicationTables(db));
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
  const row = await directory(applicationTables(db))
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
    const adb = trx.$extendTables<ApplicationTables>();
    const now = clock.now();
    let inserted: ApplicationRow;
    try {
      inserted = await adb
        .insertInto("application")
        .values({ ...fields, created_at: now, updated_at: now })
        .returningAll()
        .executeTakeFirstOrThrow();
    } catch (error) {
      rethrowApplicationViolation(error);
    }
    const row = await directory(adb)
      .where("application.id", "=", inserted.id)
      .executeTakeFirstOrThrow();
    const receipt = await audit(
      applicationAudit("created", {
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
    const adb = trx.$extendTables<ApplicationTables>();
    const current = await adb
      .selectFrom("application")
      .selectAll()
      .where("id", "=", applicationId)
      .forUpdate()
      .executeTakeFirst();
    if (!current) throw applicationNotFound();
    const fields = applicationFields(input, current);
    let updated: ApplicationRow;
    try {
      updated = await adb
        .updateTable("application")
        .set({ ...fields, updated_at: clock.now() })
        .where("id", "=", applicationId)
        .returningAll()
        .executeTakeFirstOrThrow();
    } catch (error) {
      rethrowApplicationViolation(error);
    }
    const row = await directory(adb)
      .where("application.id", "=", applicationId)
      .executeTakeFirstOrThrow();
    const receipt = await audit(
      applicationAudit("updated", {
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
    const adb = trx.$extendTables<ApplicationTables>();
    const current = await adb
      .selectFrom("application")
      .selectAll()
      .where("id", "=", applicationId)
      .forUpdate()
      .executeTakeFirst();
    if (!current) throw applicationNotFound();
    // Same lock order as assignEntitlementsApplication, so a concurrent assignment waits
    // instead of deadlocking with the detach.
    const linked = await adb
      .selectFrom("entitlement")
      .select("id")
      .where("application_id", "=", applicationId)
      .orderBy("id")
      .forUpdate()
      .execute();
    if (linked.length > 0) {
      await adb
        .updateTable("entitlement")
        .set({ revision: (eb) => eb("revision", "+", 1) })
        .where("application_id", "=", applicationId)
        .execute();
    }
    // The foreign key detaches the access items.
    await adb.deleteFrom("application").where("id", "=", applicationId).execute();
    const receipt = await audit(
      applicationAudit("deleted", {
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
    const adb = trx.$extendTables<ApplicationTables>();
    // A key share makes a concurrent delete or rename wait for this assignment, and reports
    // a deleted application as missing instead of failing the reference check.
    const application =
      requested === null
        ? undefined
        : await adb
            .selectFrom("application")
            .select(["id", "slug"])
            .where("id", "=", requested)
            .forKeyShare()
            .executeTakeFirst();
    if (requested !== null && !application) throw applicationNotFound();
    const target = application?.id ?? null;
    const locked = await adb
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
      await adb
        .updateTable("entitlement")
        .set({ application_id: target, revision: (eb) => eb("revision", "+", 1) })
        .where(
          "id",
          "in",
          changes.map((change) => String(change.id)),
        )
        .execute();
    }
    const event = applicationAudit(target === null ? "unassigned" : "assigned", {
      applicationId: target,
      ...(application ? { applicationSlug: application.slug } : {}),
      entitlements: changes,
    });
    const receipt = await audit(ids.length === 1 ? { ...event, objectId: Number(ids[0]) } : event);
    return {
      result: { entitlementIds: ids.map(Number), applicationId: target, changed: changes.length },
      audit: receipt,
    };
  });
}
