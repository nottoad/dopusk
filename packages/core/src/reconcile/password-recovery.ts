import type { ReconcileMode } from "@dopusk/config";
import type { ExternalRef } from "@dopusk/connector-kit";
import type { DB } from "@dopusk/db";
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from "kysely";

export interface PasswordRecoveryQueryClient {
  query(
    text: string,
    values?: readonly unknown[],
  ): Promise<{ readonly rows: readonly Record<string, unknown>[] }>;
}

const recoveryQueryCompiler = new Kysely<DB>({
  dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (db) => new PostgresIntrospector(db),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  },
});

function isKyselyDb(db: Kysely<DB> | PasswordRecoveryQueryClient): db is Kysely<DB> {
  return "selectFrom" in db && typeof db.selectFrom === "function";
}

function roleObject(ref: unknown): string | undefined {
  if (ref === null || typeof ref !== "object" || Array.isArray(ref)) return undefined;
  const object = "object" in ref ? ref.object : undefined;
  return typeof object === "string" && object.trim() ? object : undefined;
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== "string") throw new TypeError(`Expected string for ${field}`);
  return value;
}

function requireNullableString(value: unknown, field: string): string | null {
  if (value === null) return null;
  if (typeof value !== "string") throw new TypeError(`Expected string or null for ${field}`);
  return value;
}

function requireBoolean(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") throw new TypeError(`Expected boolean for ${field}`);
  return value;
}

function requireDate(value: unknown, field: string): Date {
  if (value instanceof Date) return value;
  throw new TypeError(`Expected Date for ${field}`);
}

function requireNullableDate(value: unknown, field: string): Date | null {
  if (value === null) return null;
  if (value instanceof Date) return value;
  throw new TypeError(`Expected Date or null for ${field}`);
}

function requireStringArray(value: unknown, field: string): readonly string[] {
  if (
    !Array.isArray(value) ||
    !value.every((entry): entry is string => typeof entry === "string")
  ) {
    throw new TypeError(`Expected string[] for ${field}`);
  }
  return value;
}

interface RecoveryStateRow {
  readonly access_period: string | number;
  readonly role_oid: string | null;
  readonly deferred_entitlement_ids: readonly string[];
  readonly end_requested: boolean;
  readonly end_role: string | null;
  readonly write_kind: string | null;
  readonly write_outcome: string | null;
  readonly sessions_ended: boolean;
  readonly person_id: string | null;
}

interface RecoveryGrantRow {
  readonly status: string;
  readonly valid_from: Date;
  readonly expires_at: Date | null;
}

interface RecoveryEntitlementRow {
  readonly external_ref: unknown;
  readonly retired_at: Date | null;
  readonly reconcile_mode: string;
}

function parseStateRow(row: Record<string, unknown>): RecoveryStateRow {
  const accessPeriod = row.access_period;
  if (typeof accessPeriod !== "string" && typeof accessPeriod !== "number") {
    throw new TypeError("Expected string or number for access_period");
  }
  return {
    access_period: accessPeriod,
    role_oid: requireNullableString(row.role_oid, "role_oid"),
    deferred_entitlement_ids: requireStringArray(
      row.deferred_entitlement_ids,
      "deferred_entitlement_ids",
    ),
    end_requested: requireBoolean(row.end_requested, "end_requested"),
    end_role: requireNullableString(row.end_role, "end_role"),
    write_kind: requireNullableString(row.write_kind, "write_kind"),
    write_outcome: requireNullableString(row.write_outcome, "write_outcome"),
    sessions_ended: requireBoolean(row.sessions_ended, "sessions_ended"),
    person_id: requireNullableString(row.person_id, "person_id"),
  };
}

function parseGrantRow(row: Record<string, unknown>): RecoveryGrantRow {
  return {
    status: requireString(row.status, "status"),
    valid_from: requireDate(row.valid_from, "valid_from"),
    expires_at: requireNullableDate(row.expires_at, "expires_at"),
  };
}

function parseEntitlementRow(row: Record<string, unknown>): RecoveryEntitlementRow {
  return {
    external_ref: row.external_ref,
    retired_at: requireNullableDate(row.retired_at, "retired_at"),
    reconcile_mode: requireString(row.reconcile_mode, "reconcile_mode"),
  };
}

export async function passwordRecoveryTargets(
  db: Kysely<DB> | PasswordRecoveryQueryClient,
  input: {
    accountId: string;
    systemId: string;
    ceiling: ReconcileMode;
    now: Date;
    lockGrants?: boolean;
  },
): Promise<ExternalRef[]> {
  if (input.ceiling !== "enforce") return [];
  const kysely = isKyselyDb(db) ? db : null;
  const queryClient = isKyselyDb(db) ? null : db;
  if (queryClient && input.lockGrants !== false) {
    throw new Error(
      "passwordRecoveryTargets requires lockGrants: false on a single-connection client",
    );
  }
  const builder = kysely ?? recoveryQueryCompiler;

  const stateQuery = builder
    .selectFrom("yandex_mdb_password_state as state")
    .innerJoin("external_account as account", "account.id", "state.external_account_id")
    .select([
      "state.access_period",
      "state.role_oid",
      "state.deferred_entitlement_ids",
      "state.end_requested",
      "state.end_role",
      "state.write_kind",
      "state.write_outcome",
      "state.sessions_ended",
      "account.person_id",
    ])
    .where("account.id", "=", input.accountId)
    .where("account.system_id", "=", input.systemId);

  let state: RecoveryStateRow | undefined;
  if (queryClient) {
    const compiled = stateQuery.compile();
    const { rows } = await queryClient.query(compiled.sql, compiled.parameters);
    state = rows[0] ? parseStateRow(rows[0]) : undefined;
  } else {
    state = await stateQuery.executeTakeFirst();
  }

  if (
    !state?.role_oid ||
    !state.person_id ||
    (Number(state.access_period) === 0 &&
      !(state.write_kind === "enable" && state.write_outcome === "pending"))
  )
    return [];
  if (state.write_kind === "end" && state.write_outcome === "succeeded" && state.sessions_ended)
    return [];

  let grantQuery = builder
    .selectFrom("access_grant as grant")
    .innerJoin("entitlement as entitlement", "entitlement.id", "grant.entitlement_id")
    .select(["grant.status", "grant.valid_from", "grant.expires_at"])
    .where("grant.person_id", "=", state.person_id)
    .where("entitlement.system_id", "=", input.systemId)
    .where("grant.status", "in", ["pending", "active", "revoking"])
    .orderBy("grant.id");
  if (input.lockGrants !== false) {
    grantQuery = grantQuery.forUpdate();
  }

  let grants: readonly RecoveryGrantRow[];
  if (queryClient) {
    const compiled = grantQuery.compile();
    const { rows } = await queryClient.query(compiled.sql, compiled.parameters);
    grants = rows.map(parseGrantRow);
  } else {
    grants = await grantQuery.execute();
  }

  if (
    grants.some(
      (grant) =>
        grant.status !== "active" ||
        (grant.valid_from <= input.now &&
          (grant.expires_at === null || grant.expires_at > input.now)),
    )
  )
    return [];
  if (state.end_requested && state.end_role) return [{ object: state.end_role }];
  const ids = state.deferred_entitlement_ids;
  if (ids.length === 0) return [];

  const targetQuery = builder
    .selectFrom("entitlement")
    .select(["id", "external_ref", "retired_at", "reconcile_mode"])
    .where("system_id", "=", input.systemId)
    .where("id", "in", ids)
    .orderBy("id");

  let targets: readonly RecoveryEntitlementRow[];
  if (queryClient) {
    const compiled = targetQuery.compile();
    const { rows } = await queryClient.query(compiled.sql, compiled.parameters);
    targets = rows.map(parseEntitlementRow);
  } else {
    targets = await targetQuery.execute();
  }

  if (
    targets.length !== ids.length ||
    targets.some((target) => target.retired_at || target.reconcile_mode !== "enforce")
  )
    return [];
  const objects = targets.map((target) => roleObject(target.external_ref));
  if (objects.some((object) => !object)) return [];
  return [...new Set(objects.filter((object): object is string => object !== undefined))].map(
    (object) => ({ object }),
  );
}
