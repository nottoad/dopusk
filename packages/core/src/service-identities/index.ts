import { type SystemConfig, systemClock } from "@dopusk/config";
import type { ConnectorSchemaMap } from "@dopusk/connector-kit";
import {
  type AdminServiceIdentitiesListQuery,
  type AdminServiceIdentitiesListResponse,
  type CreateServiceIdentityBody,
  createServiceIdentityBodySchema,
  DEFAULT_LIST_LIMIT,
  MAX_LIST_LIMIT,
  type MyServiceIdentitiesResponse,
  type PersonStatus,
  type RequestDetail,
  type RetireServiceIdentityBody,
  retireServiceIdentityBodySchema,
  type ServiceIdentity,
  type SetServiceIdentityOwnerBody,
  setServiceIdentityOwnerBodySchema,
} from "@dopusk/contract";
import type { DopuskDatabase } from "@dopusk/db";
import { sql } from "kysely";
import type { Actor } from "../actor";
import { AUDIT_ACTION, AUDIT_OBJECT_TYPE, type AuditLogger, auditedTransaction } from "../audit";
import { isUserBanned, requireAdmin, type UserActor } from "../auth";
import type { Clock } from "../clock";
import { AppError } from "../errors";
import {
  type OffboardingNotifier,
  runOffboarding,
  validateLockedOffboardingTarget,
  withDeadlockRetry,
} from "../offboarding/service";
import type { OutboxService } from "../outbox";
import { callerOf, PERSON_COLUMNS, requireUser, toPersonSummary } from "../requests/common";
import { buildRequestDetail } from "../requests/read";
import { readServiceIdentitiesEnabled } from "../settings/read-key";

const MAX_PG_BIGINT = 9_223_372_036_854_775_807n;
const DEFAULT_RETIRE_JUSTIFICATION = "Service identity retired";
const ID_RE = /^[1-9]\d{0,17}$/;

export interface ServiceIdentityOptions {
  clock?: Clock;
  correlationId?: string;
  logger?: AuditLogger;
  secretValues?: readonly string[];
}

export interface RetireServiceIdentityOptions extends ServiceIdentityOptions {
  outbox: OutboxService;
  connectorSchemas: ConnectorSchemaMap;
  notify?: OffboardingNotifier;
  identitySystemCode?: string;
  systems?: readonly SystemConfig[];
}

function normalizePositiveId(id: number, path: string, label: string): string {
  if (!Number.isSafeInteger(id) || id <= 0 || BigInt(id) > MAX_PG_BIGINT) {
    throw new AppError("validation", `Invalid ${label}`, {
      issues: [{ path, message: "Expected a positive integer" }],
    });
  }
  return String(id);
}

function isLoginUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "23505" &&
    "constraint" in error &&
    error.constraint === "person_login_key"
  );
}

function isEligibleOwnerPerson(person: {
  kind: string;
  status: string;
  merged_into: string | null;
}): boolean {
  return (
    (person.kind === "employee" || person.kind === "guest") &&
    person.status === "active" &&
    person.merged_into === null
  );
}

interface ServiceIdentityRow {
  id: string;
  login: string;
  full_name: string;
  status: string;
  purpose: string | null;
  created_at: Date;
  disabled_at: Date | null;
  owner_id: string | null;
  owner_login: string | null;
  owner_full_name: string | null;
  owner_kind: string | null;
  owner_status: string | null;
  owner_title: string | null;
  owner_team: string | null;
}

function toServiceIdentity(row: ServiceIdentityRow): ServiceIdentity {
  const owner =
    row.owner_id !== null &&
    row.owner_login !== null &&
    row.owner_full_name !== null &&
    row.owner_kind !== null &&
    row.owner_status !== null
      ? toPersonSummary({
          id: row.owner_id,
          login: row.owner_login,
          full_name: row.owner_full_name,
          kind: row.owner_kind,
          status: row.owner_status,
          title: row.owner_title,
          team: row.owner_team,
        })
      : undefined;
  return {
    id: Number(row.id),
    login: row.login,
    fullName: row.full_name,
    status: row.status as PersonStatus,
    ...(owner !== undefined ? { owner } : {}),
    ...(row.purpose !== null ? { purpose: row.purpose } : {}),
    createdAt: row.created_at.toISOString(),
    ...(row.disabled_at !== null ? { disabledAt: row.disabled_at.toISOString() } : {}),
  };
}

// `createdAt` is the database timestamp with its microseconds: a JS Date would cut it to
// milliseconds, and a page boundary inside one millisecond would skip or repeat rows.
interface ServiceIdentityCursor {
  createdAt: string;
  id: string;
}

const CURSOR_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

function isCursorTimestamp(value: string): boolean {
  if (!CURSOR_TIMESTAMP_RE.test(value)) {
    return false;
  }
  const wholeMs = new Date(`${value.slice(0, 23)}Z`);
  // The round trip rejects dates that Date would roll over, such as 30 February.
  return (
    !Number.isNaN(wholeMs.getTime()) &&
    wholeMs.getUTCFullYear() >= 1 &&
    wholeMs.toISOString().slice(0, 19) === value.slice(0, 19)
  );
}

function invalidCursor(): AppError {
  return new AppError("validation", "Invalid pagination cursor", {
    issues: [{ path: "cursor", message: "Invalid pagination cursor" }],
  });
}

function encodeCursor(cursor: ServiceIdentityCursor): string {
  return Buffer.from(
    JSON.stringify({ createdAt: cursor.createdAt, id: cursor.id }),
    "utf8",
  ).toString("base64url");
}

function decodeCursor(raw: string): ServiceIdentityCursor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw invalidCursor();
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("createdAt" in parsed) ||
    !("id" in parsed) ||
    typeof parsed.createdAt !== "string" ||
    typeof parsed.id !== "string" ||
    !ID_RE.test(parsed.id) ||
    !isCursorTimestamp(parsed.createdAt)
  ) {
    throw invalidCursor();
  }
  return { createdAt: parsed.createdAt, id: parsed.id };
}

export async function createServiceIdentity(
  db: DopuskDatabase,
  actor: Actor | null,
  input: CreateServiceIdentityBody,
  options: ServiceIdentityOptions = {},
): Promise<ServiceIdentity> {
  const issuer = requireUser(actor);
  const parsed = createServiceIdentityBodySchema.safeParse(input);
  if (!parsed.success) {
    throw new AppError("validation", "Invalid service identity", {
      issues: parsed.error.issues.map((issue) => ({
        path: issue.path.join("."),
        message: issue.message,
      })),
    });
  }

  return auditedTransaction(
    db,
    {
      actor: issuer,
      clock: options.clock,
      correlationId: options.correlationId,
      logger: options.logger,
      secretValues: options.secretValues,
    },
    async (ctx) => {
      if (!(await readServiceIdentitiesEnabled(ctx.trx))) {
        throw new AppError("forbidden", "Service identities are turned off in the settings", {
          reason: "service_identities_disabled",
        });
      }

      const issuerPersonId = String(issuer.personId);
      const person = await ctx.trx
        .selectFrom("person")
        .select([...PERSON_COLUMNS, "merged_into"])
        .where("id", "=", issuerPersonId)
        .forUpdate()
        .executeTakeFirst();
      const user = await ctx.trx
        .selectFrom("auth_user")
        .select(["id", "role", "banned", "ban_expires"])
        .where("id", "=", issuer.userId)
        .where("person_id", "=", issuerPersonId)
        .forUpdate()
        .executeTakeFirst();
      const now = ctx.clock.now();
      if (
        !person ||
        !isEligibleOwnerPerson(person) ||
        !user ||
        (user.role !== "user" && user.role !== "admin") ||
        isUserBanned(user.banned, user.ban_expires, now)
      ) {
        throw new AppError(
          "forbidden",
          "Only an active employee or guest with sign-in can create a service identity",
          { reason: "owner_not_eligible" },
        );
      }

      let created: {
        id: string;
        login: string;
        full_name: string;
        status: string;
        purpose: string | null;
        created_at: Date;
        disabled_at: Date | null;
      };
      try {
        created = await ctx.trx
          .insertInto("person")
          .values({
            login: parsed.data.login,
            full_name: parsed.data.fullName,
            email: null,
            kind: "service",
            status: "active",
            owner_id: person.id,
            purpose: parsed.data.purpose,
            created_at: now,
          })
          .returning(["id", "login", "full_name", "status", "purpose", "created_at", "disabled_at"])
          .executeTakeFirstOrThrow();
      } catch (error) {
        if (isLoginUniqueViolation(error)) {
          throw new AppError("conflict", "Login is already taken", { reason: "login_taken" });
        }
        throw error;
      }

      const audit = await ctx.audit({
        action: AUDIT_ACTION.SERVICE_IDENTITY_CREATED,
        objectType: AUDIT_OBJECT_TYPE.PERSON,
        objectId: Number(created.id),
        details: {
          personId: Number(created.id),
          personLogin: created.login,
          personName: created.full_name,
          ownerId: Number(person.id),
          purpose: parsed.data.purpose,
        },
      });

      return {
        result: {
          id: Number(created.id),
          login: created.login,
          fullName: created.full_name,
          status: created.status as PersonStatus,
          owner: toPersonSummary(person),
          ...(created.purpose !== null ? { purpose: created.purpose } : {}),
          createdAt: created.created_at.toISOString(),
          ...(created.disabled_at !== null
            ? { disabledAt: created.disabled_at.toISOString() }
            : {}),
        },
        audit,
      };
    },
  );
}

export async function listMyServiceIdentities(
  db: DopuskDatabase,
  actor: Actor | null,
): Promise<MyServiceIdentitiesResponse> {
  const owner = requireUser(actor);
  const rows = await db
    .selectFrom("person as s")
    .innerJoin("person as owner", "owner.id", "s.owner_id")
    .select([
      "s.id",
      "s.login",
      "s.full_name",
      "s.status",
      "s.purpose",
      "s.created_at",
      "s.disabled_at",
      "owner.id as owner_id",
      "owner.login as owner_login",
      "owner.full_name as owner_full_name",
      "owner.kind as owner_kind",
      "owner.status as owner_status",
      "owner.title as owner_title",
      "owner.team as owner_team",
    ])
    .where("s.kind", "=", "service")
    .where("s.owner_id", "=", String(owner.personId))
    .where("s.merged_into", "is", null)
    .orderBy("s.created_at", "desc")
    .orderBy("s.id", "desc")
    .execute();

  return { items: rows.map(toServiceIdentity) };
}

export async function listAdminServiceIdentities(
  db: DopuskDatabase,
  actor: Actor | null,
  query: AdminServiceIdentitiesListQuery = {},
): Promise<AdminServiceIdentitiesListResponse> {
  requireAdmin(actor);
  const limit = Math.min(Math.max(1, query.limit ?? DEFAULT_LIST_LIMIT), MAX_LIST_LIMIT);
  const cursor = query.cursor === undefined ? undefined : decodeCursor(query.cursor);

  let builder = db
    .selectFrom("person as s")
    .leftJoin("person as owner", "owner.id", "s.owner_id")
    .select([
      "s.id",
      "s.login",
      "s.full_name",
      "s.status",
      "s.purpose",
      "s.created_at",
      sql<string>`to_char(s.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as(
        "created_at_us",
      ),
      "s.disabled_at",
      "owner.id as owner_id",
      "owner.login as owner_login",
      "owner.full_name as owner_full_name",
      "owner.kind as owner_kind",
      "owner.status as owner_status",
      "owner.title as owner_title",
      "owner.team as owner_team",
    ])
    .where("s.kind", "=", "service")
    .where("s.merged_into", "is", null);

  if (query.ownerId !== undefined) {
    builder = builder.where(
      "s.owner_id",
      "=",
      normalizePositiveId(query.ownerId, "ownerId", "owner ID"),
    );
  }
  if (cursor) {
    builder = builder.where(
      sql<boolean>`(s.created_at, s.id) < (${cursor.createdAt}::timestamptz, ${cursor.id}::bigint)`,
    );
  }

  const rows = await builder
    .orderBy("s.created_at", "desc")
    .orderBy("s.id", "desc")
    .limit(limit + 1)
    .execute();

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const last = page.at(-1);

  return {
    items: page.map(toServiceIdentity),
    nextCursor:
      hasMore && last ? encodeCursor({ createdAt: last.created_at_us, id: last.id }) : null,
  };
}

export async function setServiceIdentityOwner(
  db: DopuskDatabase,
  actor: Actor | null,
  id: number,
  body: SetServiceIdentityOwnerBody,
  options: ServiceIdentityOptions = {},
): Promise<ServiceIdentity> {
  const admin = requireAdmin(actor);
  const targetId = normalizePositiveId(id, "id", "service identity ID");
  const parsed = setServiceIdentityOwnerBodySchema.safeParse(body);
  if (!parsed.success) {
    throw new AppError("validation", "Invalid owner assignment", {
      issues: parsed.error.issues.map((issue) => ({
        path: issue.path.join("."),
        message: issue.message,
      })),
    });
  }
  const newOwnerId = normalizePositiveId(parsed.data.ownerId, "ownerId", "owner ID");

  return withDeadlockRetry(() =>
    auditedTransaction(
      db,
      {
        actor: admin,
        clock: options.clock,
        correlationId: options.correlationId,
        logger: options.logger,
        secretValues: options.secretValues,
      },
      async (ctx) => {
        // Lock both person rows in ascending ID order to prevent deadlocks and keep invariants under lock.
        const lockIds = [...new Set([targetId, newOwnerId])].sort((a, b) => Number(a) - Number(b));
        const locked = await ctx.trx
          .selectFrom("person")
          .select([
            ...PERSON_COLUMNS,
            "owner_id",
            "purpose",
            "merged_into",
            "created_at",
            "disabled_at",
          ])
          .where("id", "in", lockIds)
          .orderBy("id", "asc")
          .forUpdate()
          .execute();
        const byId = new Map(locked.map((row) => [row.id, row]));

        const target = byId.get(targetId);
        if (target?.kind !== "service") {
          throw new AppError("not_found", "Service identity not found");
        }
        if (target.merged_into !== null) {
          throw new AppError("conflict", "Service identity is merged", { reason: "person_merged" });
        }
        if (target.status === "disabled") {
          throw new AppError("conflict", "Service identity is disabled", {
            reason: "person_disabled",
          });
        }

        const targetAuthUser = await ctx.trx
          .selectFrom("auth_user")
          .select("id")
          .where("person_id", "=", target.id)
          .forUpdate()
          .executeTakeFirst();
        if (targetAuthUser) {
          throw new AppError(
            "conflict",
            "This service identity has a sign-in account and cannot take an owner",
            { reason: "service_identity_has_sign_in" },
          );
        }

        const newOwner = byId.get(newOwnerId);
        if (!newOwner || newOwner.id === target.id || !isEligibleOwnerPerson(newOwner)) {
          throw new AppError("conflict", "Owner must be an active employee or guest", {
            reason: "owner_not_eligible",
          });
        }

        const previousOwnerId = target.owner_id !== null ? Number(target.owner_id) : null;
        await ctx.trx
          .updateTable("person")
          .set({ owner_id: newOwner.id, email: null })
          .where("id", "=", target.id)
          .execute();

        const audit = await ctx.audit({
          action: AUDIT_ACTION.SERVICE_IDENTITY_OWNER_CHANGED,
          objectType: AUDIT_OBJECT_TYPE.PERSON,
          objectId: Number(target.id),
          details: {
            personId: Number(target.id),
            personLogin: target.login,
            personName: target.full_name,
            source: "admin",
            before: { ownerId: previousOwnerId },
            after: { ownerId: Number(newOwner.id) },
          },
        });

        return {
          result: {
            id: Number(target.id),
            login: target.login,
            fullName: target.full_name,
            status: target.status as PersonStatus,
            owner: toPersonSummary(newOwner),
            ...(target.purpose !== null ? { purpose: target.purpose } : {}),
            createdAt: target.created_at.toISOString(),
            ...(target.disabled_at !== null
              ? { disabledAt: target.disabled_at.toISOString() }
              : {}),
          },
          audit,
        };
      },
    ),
  );
}

async function retireServiceIdentity(
  db: DopuskDatabase,
  operator: UserActor,
  id: number,
  body: RetireServiceIdentityBody,
  scope: "me" | "admin",
  options: RetireServiceIdentityOptions,
): Promise<RequestDetail> {
  const targetId = normalizePositiveId(id, "id", "service identity ID");
  const parsed = retireServiceIdentityBodySchema.safeParse(body ?? {});
  if (!parsed.success) {
    throw new AppError("validation", "Invalid retirement request", {
      issues: parsed.error.issues.map((issue) => ({
        path: issue.path.join("."),
        message: issue.message,
      })),
    });
  }
  const justification = parsed.data.justification ?? DEFAULT_RETIRE_JUSTIFICATION;
  const clock = options.clock ?? systemClock;

  return withDeadlockRetry(() =>
    auditedTransaction(
      db,
      {
        actor: operator,
        clock,
        correlationId: options.correlationId,
        logger: options.logger,
        secretValues: options.secretValues,
      },
      async (ctx) => {
        const now = ctx.clock.now();
        const person = await ctx.trx
          .selectFrom("person")
          .selectAll()
          .where("id", "=", targetId)
          .forUpdate()
          .executeTakeFirst();

        if (person?.kind !== "service") {
          throw new AppError("not_found", "Service identity not found");
        }
        if (scope === "me" && person.owner_id !== String(operator.personId)) {
          throw new AppError("not_found", "Service identity not found");
        }
        if (person.merged_into !== null) {
          throw new AppError("conflict", "Service identity is merged", { reason: "person_merged" });
        }

        const target = await validateLockedOffboardingTarget(
          ctx.trx,
          { person, lockedRecipients: new Map() },
          undefined,
          now,
        );

        const offboarding = await runOffboarding(
          ctx.trx,
          ctx.audit,
          {
            target,
            authorPersonId: operator.personId,
            justification,
            ownershipTransfer: undefined,
            now,
          },
          {
            clock,
            correlationId: options.correlationId,
            logger: options.logger,
            secretValues: options.secretValues,
            outbox: options.outbox,
            connectorSchemas: options.connectorSchemas,
            notify: options.notify,
          },
        );

        const retiredReceipt = await ctx.audit({
          action: AUDIT_ACTION.SERVICE_IDENTITY_RETIRED,
          objectType: AUDIT_OBJECT_TYPE.PERSON,
          objectId: Number(person.id),
          details: {
            personId: Number(person.id),
            personLogin: person.login,
            personName: person.full_name,
            ...(person.owner_id !== null ? { ownerId: Number(person.owner_id) } : {}),
            requestId: Number(offboarding.request.id),
            comment: justification,
          },
        });

        const detail = await buildRequestDetail(
          ctx.trx,
          offboarding.request,
          callerOf(operator),
          options.identitySystemCode,
          now,
          options.systems,
        );

        return {
          result: detail,
          audits: [offboarding.receipt, retiredReceipt],
        };
      },
    ),
  );
}

// Another person's service identity answers 404 so its existence stays hidden.
export async function retireMyServiceIdentity(
  db: DopuskDatabase,
  actor: Actor | null,
  id: number,
  body: RetireServiceIdentityBody,
  options: RetireServiceIdentityOptions,
): Promise<RequestDetail> {
  const owner = requireUser(actor);
  return retireServiceIdentity(db, owner, id, body, "me", options);
}

export async function retireServiceIdentityAsAdmin(
  db: DopuskDatabase,
  actor: Actor | null,
  id: number,
  body: RetireServiceIdentityBody,
  options: RetireServiceIdentityOptions,
): Promise<RequestDetail> {
  return retireServiceIdentity(db, requireAdmin(actor), id, body, "admin", options);
}
