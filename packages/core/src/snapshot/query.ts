import { type AppConfig, getEffectiveSystemCeiling } from "@dopusk/config";
import {
  IAM_SUBJECT_AMBIGUOUS_SNAPSHOT_KEY,
  IAM_SUBJECT_ID_SNAPSHOT_KEY,
} from "@dopusk/connector-keycloak/schema";
import {
  type AdminSystemSummary,
  type AdminSystemsListResponse,
  type ConnectionCheckWarning,
  connectionCheckPermissionSchema,
  connectionCheckWarningSchema,
  connectorErrorReasonSchema,
  DEFAULT_LIST_LIMIT,
  MAX_LIST_LIMIT,
  type OwnerPerson,
  type SnapshotObject,
  type SystemLastCheck,
  type SystemObjectsQuery,
  type SystemObjectsResponse,
} from "@dopusk/contract";
import type { DB, DopuskDatabase, Json } from "@dopusk/db";
import { sql, type Transaction } from "kysely";
import type { Actor } from "../actor";
import { requireAdmin, requireAuth } from "../auth";
import { AppError } from "../errors";

export type SnapshotDb = DopuskDatabase | Transaction<DB>;

export interface SystemSnapshotMeta {
  snapshotAt: Date | null;
  snapshotMissing: boolean;
}

export interface SystemIconData {
  icon: Uint8Array;
  iconType: "image/png" | "image/x-icon";
  iconAt: Date;
}

const POSITIVE_INT_RE = /^[1-9]\d*$/;
const MAX_PG_BIGINT = 9_223_372_036_854_775_807n;

const DEFAULT_KEYCLOAK_FORBIDDEN_REALM_ROLES = new Set([
  "admin",
  "create-realm",
  "manage-realm",
  "realm-admin",
]);
const DEFAULT_KEYCLOAK_FORBIDDEN_CLIENTS = new Set(["realm-management"]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

function toIsoString(value: Date | string): string {
  return toDate(value).toISOString();
}

function escapeLikePattern(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

function encodeObjectCursor(id: string): string {
  return Buffer.from(JSON.stringify({ id }), "utf8").toString("base64url");
}

function decodeObjectCursor(raw: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw new AppError("validation", "Invalid pagination cursor", {
      issues: [{ path: "cursor", message: "Invalid pagination cursor" }],
    });
  }

  if (
    !isPlainRecord(parsed) ||
    typeof parsed.id !== "string" ||
    !POSITIVE_INT_RE.test(parsed.id) ||
    BigInt(parsed.id) > MAX_PG_BIGINT
  ) {
    throw new AppError("validation", "Invalid pagination cursor", {
      issues: [{ path: "cursor", message: "Invalid pagination cursor" }],
    });
  }

  return parsed.id;
}

function isRoleForbiddenByConfig(
  attrs: Record<string, unknown>,
  connectorType: string,
  connection: Record<string, unknown> | undefined,
): boolean {
  if (attrs.forbidden === true) {
    return true;
  }

  const scope = typeof attrs.scope === "string" ? attrs.scope : undefined;
  const roleName = typeof attrs.role === "string" ? attrs.role : undefined;
  const clientName = typeof attrs.client === "string" ? attrs.client : undefined;

  if (connectorType === "keycloak") {
    if (scope === "realm" && roleName && DEFAULT_KEYCLOAK_FORBIDDEN_REALM_ROLES.has(roleName)) {
      return true;
    }
    if (scope === "client" && clientName && DEFAULT_KEYCLOAK_FORBIDDEN_CLIENTS.has(clientName)) {
      return true;
    }
  }

  const rawForbidden = connection?.forbiddenRoles;
  if (!isPlainRecord(rawForbidden)) {
    return false;
  }

  if (scope === "realm" && roleName && Array.isArray(rawForbidden.realm)) {
    if (rawForbidden.realm.some((entry) => entry === roleName)) {
      return true;
    }
  }

  if (
    scope === "client" &&
    clientName &&
    roleName &&
    isPlainRecord(rawForbidden.clients) &&
    Array.isArray(rawForbidden.clients[clientName])
  ) {
    const clientRoles = rawForbidden.clients[clientName] as unknown[];
    if (clientRoles.some((entry) => entry === roleName)) {
      return true;
    }
  }

  return false;
}

function extractDoneTaskSnapshotAt(result: Json | null, finishedAt: Date | null): Date | null {
  if (isPlainRecord(result) && typeof result.snapshotAt === "string") {
    const parsed = new Date(result.snapshotAt);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed;
    }
  }
  return finishedAt;
}

export async function getSystemSnapshotMeta(
  db: SnapshotDb,
  systemId: string | number,
): Promise<SystemSnapshotMeta> {
  const sid = String(systemId);
  const maxObj = await db
    .selectFrom("external_object")
    .select((eb) => eb.fn.max<Date | string | null>("seen_at").as("max_seen_at"))
    .where("system_id", "=", sid)
    .executeTakeFirst();

  if (maxObj?.max_seen_at !== null && maxObj?.max_seen_at !== undefined) {
    return {
      snapshotAt: toDate(maxObj.max_seen_at),
      snapshotMissing: false,
    };
  }

  const lastDoneTask = await db
    .selectFrom("outbox_task")
    .select(["finished_at", "result"])
    .where("system_id", "=", sid)
    .where("operation", "=", "refresh_snapshot")
    .where("status", "=", "done")
    .orderBy("id", "desc")
    .limit(1)
    .executeTakeFirst();

  if (lastDoneTask) {
    const at = extractDoneTaskSnapshotAt(lastDoneTask.result, lastDoneTask.finished_at);
    if (at !== null) {
      return { snapshotAt: at, snapshotMissing: false };
    }
  }

  return { snapshotAt: null, snapshotMissing: true };
}

export async function listSnapshotObjects(
  db: SnapshotDb,
  actor: Actor | null,
  systemCode: string,
  query: SystemObjectsQuery = {},
  config?: Pick<AppConfig, "systems">,
): Promise<SystemObjectsResponse> {
  requireAdmin(actor);

  const system = await db
    .selectFrom("target_system")
    .select(["id", "code", "connector_type"])
    .where("code", "=", systemCode)
    .executeTakeFirst();

  if (!system) {
    throw new AppError("not_found", `System "${systemCode}" not found`);
  }

  const meta = await getSystemSnapshotMeta(db, system.id);
  if (meta.snapshotMissing || meta.snapshotAt === null) {
    return {
      items: [],
      nextCursor: null,
      snapshotAt: null,
      snapshotMissing: true,
    };
  }

  const rawLimit = query.limit ?? DEFAULT_LIST_LIMIT;
  const limit = Math.min(Math.max(1, rawLimit), MAX_LIST_LIMIT);
  const cursorId = query.cursor ? decodeObjectCursor(query.cursor) : undefined;

  let builder = db
    .selectFrom("external_object")
    .select(["id", "external_id", "kind", "name", "parent_external_id", "attrs", "seen_at"])
    .where("system_id", "=", system.id);

  if (query.kind) {
    builder = builder.where("kind", "=", query.kind);
  } else {
    builder = builder.where("kind", "in", ["group", "role", "account"]);
  }

  if (query.q !== undefined) {
    if (query.q.includes("\0")) {
      throw new AppError("validation", "Invalid q filter", {
        issues: [{ path: "q", message: "Must not contain NUL bytes" }],
      });
    }
    const trimmed = query.q.trim();
    if (trimmed.length > 0) {
      const pattern = `%${escapeLikePattern(trimmed)}%`;
      builder = builder.where((eb) =>
        eb.or([
          eb(sql<string>`${sql.ref("name")} collate "und-x-icu"`, "ilike", pattern),
          eb(sql<string>`${sql.ref("external_id")} collate "und-x-icu"`, "ilike", pattern),
        ]),
      );
    }
  }

  if (cursorId !== undefined) {
    builder = builder.where("id", ">", cursorId);
  }

  const rows = await builder
    .orderBy("id", "asc")
    .limit(limit + 1)
    .execute();

  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const systemConfig = config?.systems.find((entry) => entry.code === system.code);

  const items: SnapshotObject[] = pageRows.map((row) => {
    // Stripped whatever the configuration says now: a stored snapshot may predate its change.
    const {
      [IAM_SUBJECT_ID_SNAPSHOT_KEY]: _subjectId,
      [IAM_SUBJECT_AMBIGUOUS_SNAPSHOT_KEY]: _subjectAmbiguous,
      ...attrs
    } = isPlainRecord(row.attrs) ? row.attrs : {};
    const kind = row.kind as "group" | "role" | "account";
    return {
      externalId: row.external_id,
      kind,
      ...(row.name !== null ? { name: row.name } : {}),
      ...(row.parent_external_id !== "" ? { parentExternalId: row.parent_external_id } : {}),
      attrs,
      ...(kind === "role"
        ? {
            forbidden: isRoleForbiddenByConfig(
              attrs,
              system.connector_type,
              systemConfig?.connection,
            ),
          }
        : {}),
      seenAt: toIsoString(row.seen_at),
    };
  });

  const lastRow = pageRows[pageRows.length - 1];
  const nextCursor = hasMore && lastRow ? encodeObjectCursor(String(lastRow.id)) : null;

  return {
    items,
    nextCursor,
    snapshotAt: meta.snapshotAt.toISOString(),
    snapshotMissing: false,
  };
}

// A stored check result must match its shape and codes: anything else is a broken record. Warnings
// are hints, so a code this build does not know, such as one written by an older worker during an
// upgrade, is dropped instead of failing the whole list.
function brokenCheck(): never {
  throw new AppError("internal", "Stored connection check result does not match its codes");
}

function storedCheck<T>(parsed: { success: true; data: T } | { success: false }): T {
  return parsed.success ? parsed.data : brokenCheck();
}

function buildLastCheckSummary(row: {
  status: string;
  result: Json | null;
  finished_at: Date | null;
  created_at: Date;
}): SystemLastCheck {
  const result = isPlainRecord(row.result) ? row.result : {};
  const checkedAt =
    typeof result.checkedAt === "string"
      ? result.checkedAt
      : toIsoString(row.finished_at ?? row.created_at);
  if (row.status === "done") {
    const ok = typeof result.ok === "boolean" ? result.ok : brokenCheck();
    const storedWarnings = Array.isArray(result.warnings) ? result.warnings : brokenCheck();
    const warnings = storedWarnings.filter(
      (code: unknown): code is ConnectionCheckWarning =>
        connectionCheckWarningSchema.safeParse(code).success,
    );
    if (ok) {
      return { ok: true, checkedAt, warnings };
    }
    const failure = isPlainRecord(result.error) ? result.error : undefined;
    return {
      ok: false,
      checkedAt,
      error: { code: storedCheck(connectorErrorReasonSchema.safeParse(failure?.code)) },
      missingPermissions: storedCheck(
        connectionCheckPermissionSchema.array().safeParse(result.missingPermissions),
      ),
      warnings,
    };
  }

  return {
    ok: false,
    checkedAt,
    error: { code: storedCheck(connectorErrorReasonSchema.safeParse(result.code)) },
    missingPermissions: [],
    warnings: [],
  };
}

export async function listAdminSystems(
  db: SnapshotDb,
  actor: Actor | null,
  config: AppConfig,
): Promise<AdminSystemsListResponse> {
  requireAdmin(actor);

  if (config.systems.length === 0) {
    return { items: [] };
  }

  const codes = config.systems.map((system) => system.code);
  const dbSystems = await db
    .selectFrom("target_system")
    .select(["id", "code", "mark", "icon_at"])
    .where("code", "in", codes)
    .execute();

  const dbByCode = new Map(dbSystems.map((row) => [row.code, row]));
  const systemIds = dbSystems.map((row) => row.id);

  const ownersBySystemId = new Map<string, OwnerPerson[]>();
  const lastCheckBySystemId = new Map<string, SystemLastCheck>();

  if (systemIds.length > 0) {
    const ownerRows = await db
      .selectFrom("system_owner")
      .innerJoin("person", "person.id", "system_owner.person_id")
      .select(["system_owner.system_id", "person.id", "person.login", "person.full_name"])
      .where("system_owner.system_id", "in", systemIds)
      .orderBy("person.full_name", "asc")
      .orderBy("person.id", "asc")
      .execute();

    for (const row of ownerRows) {
      const list = ownersBySystemId.get(row.system_id) ?? [];
      list.push({
        id: Number(row.id),
        login: row.login,
        fullName: row.full_name,
      });
      ownersBySystemId.set(row.system_id, list);
    }

    const checkRows = await db
      .selectFrom("outbox_task")
      .distinctOn("system_id")
      .select(["system_id", "status", "result", "finished_at", "created_at"])
      .where("system_id", "in", systemIds)
      .where("operation", "=", "check_connection")
      .where("status", "in", ["done", "failed"])
      .orderBy("system_id", "asc")
      .orderBy("id", "desc")
      .execute();

    for (const row of checkRows) {
      if (row.system_id === null) {
        continue;
      }
      lastCheckBySystemId.set(row.system_id, buildLastCheckSummary(row));
    }
  }

  const items: AdminSystemSummary[] = [];
  for (const system of config.systems) {
    const dbRow = dbByCode.get(system.code);
    const meta = dbRow
      ? await getSystemSnapshotMeta(db, dbRow.id)
      : { snapshotAt: null, snapshotMissing: true };
    const lastCheck = dbRow ? lastCheckBySystemId.get(dbRow.id) : undefined;
    const owners = dbRow ? ownersBySystemId.get(dbRow.id) : undefined;

    items.push({
      ...(dbRow ? { id: Number(dbRow.id) } : {}),
      code: system.code,
      name: system.name,
      type: system.type,
      connection: structuredClone(system.connection),
      reconcileCeiling: system.reconcileCeiling,
      effectiveCeiling: getEffectiveSystemCeiling(system.reconcileCeiling, config.reconcileCeiling),
      snapshotAt: meta.snapshotAt ? meta.snapshotAt.toISOString() : null,
      snapshotMissing: meta.snapshotMissing,
      ...(lastCheck !== undefined ? { lastCheck } : {}),
      mark: dbRow?.mark ?? system.mark ?? 0,
      ...(dbRow?.icon_at !== null && dbRow?.icon_at !== undefined
        ? { iconAt: toIsoString(dbRow.icon_at) }
        : {}),
      ...(owners && owners.length > 0 ? { owners } : {}),
    });
  }

  return { items };
}

export async function getSystemIcon(
  db: SnapshotDb,
  actor: Actor | null,
  systemCode: string,
): Promise<SystemIconData> {
  requireAuth(actor);

  const row = await db
    .selectFrom("target_system")
    .select(["icon", "icon_type", "icon_at"])
    .where("code", "=", systemCode)
    .executeTakeFirst();

  if (!row || row.icon === null || row.icon_type === null || row.icon_at === null) {
    throw new AppError("not_found", `Icon for system "${systemCode}" not found`);
  }

  return {
    icon: new Uint8Array(row.icon),
    iconType: row.icon_type as "image/png" | "image/x-icon",
    iconAt: toDate(row.icon_at),
  };
}
