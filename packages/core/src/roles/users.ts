import { systemClock } from "@dopusk/config";
import type {
  AdminUser,
  AdminUsersListQuery,
  AdminUsersListResponse,
  BanUserBody,
  PersonKind,
  PersonStatus,
  RevokeSessionsResponse,
  UnbanUserBody,
  UserRole,
  UserSessionsResponse,
} from "@dopusk/contract";
import { DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT } from "@dopusk/contract";
import type { DB, DopuskDatabase } from "@dopusk/db";
import { sql, type Transaction } from "kysely";
import type { Actor } from "../actor";
import {
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
  type AuditLogger,
  audit,
  auditedTransaction,
  discardTransactionAuditLogs,
  flushTransactionAuditLogs,
} from "../audit";
import { isUserBanned, requireAdmin } from "../auth";
import type { Clock } from "../clock";
import { AppError } from "../errors";

type RoleNotifierEvent =
  | {
      event: "role.granted";
      dedupeKey: string;
      payload: {
        personName: string;
        actorName: string;
        occurredAt: string;
      };
    }
  | {
      event: "role.removed";
      dedupeKey: string;
      payload: {
        personName: string;
        actorName: string;
        occurredAt: string;
      };
    };

export type RoleNotifier = (trx: Transaction<DB>, event: RoleNotifierEvent) => Promise<unknown>;

export interface RoleMutationOptions {
  clock?: Clock;
  correlationId?: string;
  logger?: AuditLogger;
  secretValues?: readonly string[];
  notify?: RoleNotifier;
}

interface UsersCursorPayload {
  adminRank: 0 | 1;
  nameLower: string;
  id: string;
}

interface JoinedAuthUserRow {
  id: string;
  name: string;
  email: string;
  role: string;
  banned: boolean;
  ban_expires: Date | null;
  ban_reason: string | null;
  person_id: string | null;
  person_login: string | null;
  person_full_name: string | null;
  person_kind: string | null;
  person_status: string | null;
  person_title: string | null;
  person_team: string | null;
  last_sign_in_at: Date | string | null;
}

interface LockedAuthUserRow {
  id: string;
  role: string;
  banned: boolean;
  ban_expires: Date | null;
  ban_reason: string | null;
  person_id: string | null;
}

function assertNoNulByte(value: string, path: string): string {
  if (value.includes("\0")) {
    throw new AppError("validation", `Invalid ${path} filter`, {
      issues: [{ path, message: "Must not contain NUL bytes" }],
    });
  }
  return value;
}

function escapeLikePattern(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

function encodeUsersCursor(payload: UsersCursorPayload): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function decodeUsersCursor(raw: string): UsersCursorPayload {
  let parsed: unknown;
  try {
    const json = Buffer.from(raw, "base64url").toString("utf8");
    parsed = JSON.parse(json);
  } catch {
    throw new AppError("validation", "Invalid pagination cursor", {
      issues: [{ path: "cursor", message: "Invalid pagination cursor" }],
    });
  }

  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("adminRank" in parsed) ||
    !("nameLower" in parsed) ||
    !("id" in parsed) ||
    (parsed.adminRank !== 0 && parsed.adminRank !== 1) ||
    typeof parsed.nameLower !== "string" ||
    typeof parsed.id !== "string" ||
    parsed.id.length === 0 ||
    parsed.nameLower.includes("\0") ||
    parsed.id.includes("\0")
  ) {
    throw new AppError("validation", "Invalid pagination cursor", {
      issues: [{ path: "cursor", message: "Invalid pagination cursor" }],
    });
  }

  return {
    adminRank: parsed.adminRank,
    nameLower: parsed.nameLower,
    id: parsed.id,
  };
}

function mapAuthUserRow(row: JoinedAuthUserRow, now: Date): AdminUser {
  const banned = isUserBanned(row.banned, row.ban_expires, now);
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    ...(row.person_id !== null && row.person_login !== null && row.person_full_name !== null
      ? {
          person: {
            id: Number(row.person_id),
            login: row.person_login,
            fullName: row.person_full_name,
            kind: row.person_kind as PersonKind,
            status: row.person_status as PersonStatus,
            ...(row.person_title !== null ? { title: row.person_title } : {}),
            ...(row.person_team !== null ? { team: row.person_team } : {}),
          },
        }
      : {}),
    role: row.role === "admin" ? "admin" : "user",
    banned,
    ...(banned && row.ban_reason !== null ? { banReason: row.ban_reason } : {}),
    ...(row.last_sign_in_at !== null
      ? {
          lastSignInAt:
            row.last_sign_in_at instanceof Date
              ? row.last_sign_in_at.toISOString()
              : new Date(row.last_sign_in_at).toISOString(),
        }
      : {}),
  };
}

export async function loadAdminUserById(
  db: DopuskDatabase | Transaction<DB>,
  userId: string,
  now: Date,
): Promise<AdminUser> {
  const row = await db
    .selectFrom("auth_user")
    .leftJoin("person", "person.id", "auth_user.person_id")
    .select([
      "auth_user.id as id",
      "auth_user.name as name",
      "auth_user.email as email",
      "auth_user.role as role",
      "auth_user.banned as banned",
      "auth_user.ban_expires as ban_expires",
      "auth_user.ban_reason as ban_reason",
      "auth_user.person_id as person_id",
      "person.login as person_login",
      "person.full_name as person_full_name",
      "person.kind as person_kind",
      "person.status as person_status",
      "person.title as person_title",
      "person.team as person_team",
      sql<Date | string | null>`(
        SELECT max(s.created_at) FROM auth_session s WHERE s.user_id = auth_user.id
      )`.as("last_sign_in_at"),
    ])
    .where("auth_user.id", "=", userId)
    .executeTakeFirst();

  if (!row) {
    throw new AppError("not_found", "User not found");
  }
  return mapAuthUserRow(row, now);
}

export async function countActiveAdmins(
  db: DopuskDatabase | Transaction<DB>,
  clock: Clock = systemClock,
): Promise<number> {
  const now = clock.now();
  const rows = await db
    .selectFrom("auth_user")
    .leftJoin("person", "person.id", "auth_user.person_id")
    .select([
      "auth_user.id",
      "auth_user.banned",
      "auth_user.ban_expires",
      "person.status as person_status",
    ])
    .where("auth_user.role", "=", "admin")
    .execute();

  let count = 0;
  for (const row of rows) {
    if (row.person_status === "disabled") continue;
    if (isUserBanned(row.banned, row.ban_expires, now)) continue;
    count += 1;
  }
  return count;
}

export async function queryAllUsers(
  db: DopuskDatabase | Transaction<DB>,
  query: AdminUsersListQuery = {},
  clock: Clock = systemClock,
): Promise<AdminUsersListResponse> {
  const rawLimit = query.limit ?? DEFAULT_LIST_LIMIT;
  const limit = Math.min(Math.max(1, rawLimit), MAX_LIST_LIMIT);
  const cursor = query.cursor ? decodeUsersCursor(query.cursor) : undefined;
  const now = clock.now();

  let builder = db
    .selectFrom("auth_user")
    .leftJoin("person", "person.id", "auth_user.person_id")
    .select([
      "auth_user.id as id",
      "auth_user.name as name",
      sql<string>`lower(${sql.ref("auth_user.name")})`.as("name_lower"),
      "auth_user.email as email",
      "auth_user.role as role",
      "auth_user.banned as banned",
      "auth_user.ban_expires as ban_expires",
      "auth_user.ban_reason as ban_reason",
      "auth_user.person_id as person_id",
      "person.login as person_login",
      "person.full_name as person_full_name",
      "person.kind as person_kind",
      "person.status as person_status",
      "person.title as person_title",
      "person.team as person_team",
      sql<Date | string | null>`(
        SELECT max(s.created_at) FROM auth_session s WHERE s.user_id = auth_user.id
      )`.as("last_sign_in_at"),
    ]);

  if (query.role) {
    builder = builder.where("auth_user.role", "=", query.role);
  }

  if (query.q) {
    const trimmed = assertNoNulByte(query.q, "q").trim();
    if (trimmed.length > 0) {
      const pattern = `%${escapeLikePattern(trimmed)}%`;
      builder = builder.where((eb) =>
        eb.or([
          eb(
            sql<boolean>`${sql.ref("auth_user.name")} COLLATE "und-x-icu" ILIKE ${pattern} ESCAPE '\\'`,
            "=",
            true,
          ),
          eb(
            sql<boolean>`${sql.ref("auth_user.email")} COLLATE "und-x-icu" ILIKE ${pattern} ESCAPE '\\'`,
            "=",
            true,
          ),
          eb(
            sql<boolean>`${sql.ref("person.login")} COLLATE "und-x-icu" ILIKE ${pattern} ESCAPE '\\'`,
            "=",
            true,
          ),
          eb(
            sql<boolean>`${sql.ref("person.full_name")} COLLATE "und-x-icu" ILIKE ${pattern} ESCAPE '\\'`,
            "=",
            true,
          ),
        ]),
      );
    }
  }

  if (cursor) {
    builder = builder.where(
      sql<boolean>`(
        (CASE WHEN ${sql.ref("auth_user.role")} = 'admin' THEN 0 ELSE 1 END),
        lower(${sql.ref("auth_user.name")}),
        ${sql.ref("auth_user.id")}
      ) > (${cursor.adminRank}, ${cursor.nameLower}, ${cursor.id})`,
    );
  }

  const rows = await builder
    .orderBy(sql`CASE WHEN ${sql.ref("auth_user.role")} = 'admin' THEN 0 ELSE 1 END`, "asc")
    .orderBy(sql`lower(${sql.ref("auth_user.name")})`, "asc")
    .orderBy("auth_user.id", "asc")
    .limit(limit + 1)
    .execute();

  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const items = pageRows.map((row) => mapAuthUserRow(row, now));

  const lastRow = pageRows[pageRows.length - 1];
  const nextCursor =
    hasMore && lastRow
      ? encodeUsersCursor({
          adminRank: lastRow.role === "admin" ? 0 : 1,
          nameLower: lastRow.name_lower,
          id: lastRow.id,
        })
      : null;

  return { items, nextCursor };
}

export async function listAdminUsers(
  db: DopuskDatabase,
  actor: Actor | null,
  query: AdminUsersListQuery = {},
  clock: Clock = systemClock,
): Promise<AdminUsersListResponse> {
  requireAdmin(actor);
  return queryAllUsers(db, query, clock);
}

export async function listUserSessions(
  db: DopuskDatabase,
  actor: Actor | null,
  userId: string,
): Promise<UserSessionsResponse> {
  requireAdmin(actor);
  const targetId = assertNoNulByte(userId, "id").trim();
  if (targetId.length === 0) {
    throw new AppError("validation", "User ID is required", {
      issues: [{ path: "id", message: "User ID is required" }],
    });
  }

  const existing = await db
    .selectFrom("auth_user")
    .select(["id"])
    .where("id", "=", targetId)
    .executeTakeFirst();
  if (!existing) {
    throw new AppError("not_found", "User not found");
  }

  const rows = await db
    .selectFrom("auth_session")
    .select(["id", "created_at", "expires_at", "ip_address", "user_agent"])
    .where("user_id", "=", targetId)
    .orderBy("created_at", "desc")
    .orderBy("id", "desc")
    .execute();

  return {
    items: rows.map((row) => ({
      id: row.id,
      createdAt:
        row.created_at instanceof Date
          ? row.created_at.toISOString()
          : new Date(row.created_at).toISOString(),
      expiresAt:
        row.expires_at instanceof Date
          ? row.expires_at.toISOString()
          : new Date(row.expires_at).toISOString(),
      ...(row.ip_address !== null ? { ipAddress: row.ip_address } : {}),
      ...(row.user_agent !== null ? { userAgent: row.user_agent } : {}),
    })),
  };
}

function assertNotSelfTarget(
  admin: Extract<Actor, { kind: "user" }>,
  targetUserId: string,
  targetPersonId: string | null,
  message: string,
): void {
  if (
    targetUserId === admin.userId ||
    (targetPersonId !== null && Number(targetPersonId) === admin.personId)
  ) {
    throw new AppError("forbidden", message, { reason: "own_role" });
  }
}

async function lockAdminsAndTarget(
  trx: Transaction<DB>,
  targetUserId: string,
): Promise<{ lockedRows: LockedAuthUserRow[]; target: LockedAuthUserRow }> {
  // Lock auth_user alone (without LEFT JOIN) so PostgreSQL FOR UPDATE succeeds cleanly.
  const lockedRows = await trx
    .selectFrom("auth_user")
    .select(["id", "role", "banned", "ban_expires", "ban_reason", "person_id"])
    .where((eb) => eb.or([eb("role", "=", "admin"), eb("id", "=", targetUserId)]))
    .orderBy("id", "asc")
    .forUpdate()
    .execute();

  const target = lockedRows.find((row) => row.id === targetUserId);
  if (!target) {
    throw new AppError("not_found", "User not found");
  }
  return { lockedRows, target };
}

async function assertNotLastAdmin(
  trx: Transaction<DB>,
  lockedRows: readonly LockedAuthUserRow[],
  target: LockedAuthUserRow,
  now: Date,
  message: string,
): Promise<void> {
  if (target.role !== "admin") {
    return;
  }

  const otherAdmins = lockedRows.filter((row) => row.role === "admin" && row.id !== target.id);
  if (otherAdmins.length === 0) {
    throw new AppError("conflict", message, { reason: "last_admin" });
  }

  const personIds = otherAdmins
    .map((row) => row.person_id)
    .filter((id): id is string => id !== null);
  const disabledPersonIds = new Set<string>();
  if (personIds.length > 0) {
    const people = await trx
      .selectFrom("person")
      .select(["id", "status"])
      .where("id", "in", personIds)
      .execute();
    for (const person of people) {
      if (person.status === "disabled") {
        disabledPersonIds.add(person.id);
      }
    }
  }

  const hasAnotherActiveAdmin = otherAdmins.some(
    (row) =>
      !isUserBanned(row.banned, row.ban_expires, now) &&
      (row.person_id === null || !disabledPersonIds.has(row.person_id)),
  );
  if (!hasAnotherActiveAdmin) {
    throw new AppError("conflict", message, { reason: "last_admin" });
  }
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
  const trimmed = row?.full_name.trim();
  return trimmed && trimmed.length > 0 ? trimmed : fallback;
}

async function setAdminRoleByAdmin(
  db: DopuskDatabase,
  actor: Actor | null,
  userId: string,
  nextRole: UserRole,
  options: RoleMutationOptions = {},
): Promise<AdminUser> {
  const admin = requireAdmin(actor);
  const targetId = assertNoNulByte(userId, "id").trim();
  if (targetId.length === 0) {
    throw new AppError("validation", "User ID is required", {
      issues: [{ path: "id", message: "User ID is required" }],
    });
  }
  assertNotSelfTarget(admin, targetId, null, "Cannot change your own role");

  const clock = options.clock ?? systemClock;
  const now = clock.now();
  let capturedTrx: Transaction<DB> | undefined;
  let wroteAudit = false;

  let updated: AdminUser;
  try {
    updated = await db.transaction().execute(async (trx) => {
      capturedTrx = trx;
      const { lockedRows, target } = await lockAdminsAndTarget(trx, targetId);
      assertNotSelfTarget(admin, target.id, target.person_id, "Cannot change your own role");

      const previousRole: UserRole = target.role === "admin" ? "admin" : "user";
      if (previousRole === nextRole) {
        return loadAdminUserById(trx, target.id, now);
      }

      if (nextRole === "user") {
        await assertNotLastAdmin(trx, lockedRows, target, now, "Cannot remove the last admin");
      }

      await trx
        .updateTable("auth_user")
        .set({ role: nextRole, updated_at: now })
        .where("id", "=", target.id)
        .execute();

      const receipt = await audit(
        trx,
        admin,
        {
          action: nextRole === "admin" ? AUDIT_ACTION.ROLE_GRANTED : AUDIT_ACTION.ROLE_REVOKED,
          objectType: AUDIT_OBJECT_TYPE.AUTH_USER,
          correlationId: options.correlationId,
          details: {
            userId: target.id,
            ...(target.person_id !== null ? { personId: Number(target.person_id) } : {}),
            before: { role: previousRole },
            after: { role: nextRole },
          },
        },
        {
          clock,
          correlationId: options.correlationId,
          secretValues: options.secretValues,
        },
      );
      wroteAudit = true;

      const nextUser = await loadAdminUserById(trx, target.id, now);
      if (options.notify) {
        const actorName = await loadActorName(trx, admin.personId, admin.login);
        const personName =
          nextUser.person?.fullName.trim() || nextUser.name.trim() || nextUser.email;
        const eventName = nextRole === "admin" ? "role.granted" : "role.removed";
        await options.notify(trx, {
          event: eventName,
          dedupeKey: `${eventName}:${receipt.event.id}`,
          payload: {
            personName,
            actorName,
            occurredAt: now.toISOString(),
          },
        });
      }

      return nextUser;
    });
  } catch (error) {
    if (capturedTrx) {
      discardTransactionAuditLogs(capturedTrx);
    }
    throw error;
  }

  if (wroteAudit && capturedTrx) {
    flushTransactionAuditLogs(capturedTrx, options.logger);
  }
  return updated;
}

export async function grantAdminRole(
  db: DopuskDatabase,
  actor: Actor | null,
  userId: string,
  options: RoleMutationOptions = {},
): Promise<AdminUser> {
  return setAdminRoleByAdmin(db, actor, userId, "admin", options);
}

export async function revokeAdminRole(
  db: DopuskDatabase,
  actor: Actor | null,
  userId: string,
  options: RoleMutationOptions = {},
): Promise<AdminUser> {
  return setAdminRoleByAdmin(db, actor, userId, "user", options);
}

export async function banUser(
  db: DopuskDatabase,
  actor: Actor | null,
  userId: string,
  body: BanUserBody,
  options: RoleMutationOptions = {},
): Promise<AdminUser> {
  const admin = requireAdmin(actor);
  const targetId = assertNoNulByte(userId, "id").trim();
  if (targetId.length === 0) {
    throw new AppError("validation", "User ID is required", {
      issues: [{ path: "id", message: "User ID is required" }],
    });
  }
  const reason = assertNoNulByte(body.reason, "reason").trim();
  if (reason.length === 0) {
    throw new AppError("validation", "Reason is required", {
      issues: [{ path: "reason", message: "Reason is required" }],
    });
  }
  assertNotSelfTarget(admin, targetId, null, "Cannot block your own sign-in");

  const clock = options.clock ?? systemClock;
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
      const { lockedRows, target } = await lockAdminsAndTarget(trx, targetId);
      assertNotSelfTarget(admin, target.id, target.person_id, "Cannot block your own sign-in");
      await assertNotLastAdmin(trx, lockedRows, target, now, "Cannot block the last admin");

      await trx
        .updateTable("auth_user")
        .set({
          banned: true,
          ban_reason: reason,
          ban_expires: null,
          updated_at: now,
        })
        .where("id", "=", target.id)
        .execute();

      await trx.deleteFrom("auth_session").where("user_id", "=", target.id).execute();

      const receipt = await record({
        action: AUDIT_ACTION.USER_BLOCKED,
        objectType: AUDIT_OBJECT_TYPE.AUTH_USER,
        details: {
          userId: target.id,
          ...(target.person_id !== null ? { personId: Number(target.person_id) } : {}),
          comment: reason,
          before: { banned: target.banned, banReason: target.ban_reason },
          after: { banned: true, banReason: reason },
        },
      });

      const updated = await loadAdminUserById(trx, target.id, now);
      return { result: updated, audit: receipt };
    },
  );
}

export async function unbanUser(
  db: DopuskDatabase,
  actor: Actor | null,
  userId: string,
  body: UnbanUserBody = {},
  options: RoleMutationOptions = {},
): Promise<AdminUser> {
  const admin = requireAdmin(actor);
  const targetId = assertNoNulByte(userId, "id").trim();
  if (targetId.length === 0) {
    throw new AppError("validation", "User ID is required", {
      issues: [{ path: "id", message: "User ID is required" }],
    });
  }
  const comment =
    body.reason !== undefined
      ? assertNoNulByte(body.reason, "reason").trim() || undefined
      : undefined;
  assertNotSelfTarget(admin, targetId, null, "Cannot unblock your own sign-in");

  const clock = options.clock ?? systemClock;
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
      const target = await trx
        .selectFrom("auth_user")
        .select(["id", "role", "banned", "ban_expires", "ban_reason", "person_id"])
        .where("id", "=", targetId)
        .forUpdate()
        .executeTakeFirst();

      if (!target) {
        throw new AppError("not_found", "User not found");
      }
      assertNotSelfTarget(admin, target.id, target.person_id, "Cannot unblock your own sign-in");

      await trx
        .updateTable("auth_user")
        .set({
          banned: false,
          ban_reason: null,
          ban_expires: null,
          updated_at: now,
        })
        .where("id", "=", target.id)
        .execute();

      const receipt = await record({
        action: AUDIT_ACTION.USER_UNBLOCKED,
        objectType: AUDIT_OBJECT_TYPE.AUTH_USER,
        details: {
          userId: target.id,
          ...(target.person_id !== null ? { personId: Number(target.person_id) } : {}),
          ...(comment !== undefined ? { comment } : {}),
          before: { banned: target.banned, banReason: target.ban_reason },
          after: { banned: false, banReason: null },
        },
      });

      const updated = await loadAdminUserById(trx, target.id, now);
      return { result: updated, audit: receipt };
    },
  );
}

export async function revokeUserSessions(
  db: DopuskDatabase,
  actor: Actor | null,
  userId: string,
  options: RoleMutationOptions = {},
): Promise<RevokeSessionsResponse> {
  const admin = requireAdmin(actor);
  const targetId = assertNoNulByte(userId, "id").trim();
  if (targetId.length === 0) {
    throw new AppError("validation", "User ID is required", {
      issues: [{ path: "id", message: "User ID is required" }],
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
    async ({ trx, audit: record }) => {
      const target = await trx
        .selectFrom("auth_user")
        .select(["id", "person_id"])
        .where("id", "=", targetId)
        .forUpdate()
        .executeTakeFirst();

      if (!target) {
        throw new AppError("not_found", "User not found");
      }

      const deleted = await trx
        .deleteFrom("auth_session")
        .where("user_id", "=", target.id)
        .returning("id")
        .execute();
      const revoked = deleted.length;

      const receipt = await record({
        action: AUDIT_ACTION.USER_SESSIONS_REVOKED,
        objectType: AUDIT_OBJECT_TYPE.AUTH_USER,
        details: {
          userId: target.id,
          ...(target.person_id !== null ? { personId: Number(target.person_id) } : {}),
          revoked,
        },
      });

      return { result: { revoked }, audit: receipt };
    },
  );
}
