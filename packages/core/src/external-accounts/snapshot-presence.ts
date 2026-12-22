import type { SystemConfig } from "@dopusk/config";
import type { DB, DopuskDatabase } from "@dopusk/db";
import { type ExpressionBuilder, sql, type Transaction } from "kysely";
import { findSystemConnection, getConnectorSchema } from "../connector-schemas";

type SnapshotDb = DopuskDatabase | Transaction<DB>;

const SELF_UNLINK_BLOCKING_GRANT_STATUSES = ["pending", "active", "revoking"] as const;
const SELF_UNLINK_BLOCKING_OUTBOX_OPERATIONS = [
  "ensure_account",
  "disable_account",
  "enable_account",
] as const;

function resolveConnectorSchema(
  connectorType: string,
  systemCode: string,
  systems?: readonly SystemConfig[],
) {
  const connection = findSystemConnection(systems, systemCode, connectorType);
  return getConnectorSchema(connectorType, connection);
}

export function hasAccountDirectory(
  connectorType: string,
  systemCode: string,
  systems?: readonly SystemConfig[],
): boolean {
  return resolveConnectorSchema(connectorType, systemCode, systems)?.accountDirectory !== "derived";
}

export function hasVerifiedExternalAccountDirectory(
  connectorType: string,
  systemCode: string,
  systems?: readonly SystemConfig[],
): boolean {
  return (
    resolveConnectorSchema(connectorType, systemCode, systems)?.accountDirectory === "external"
  );
}

export async function lockPersonSystemAccess(
  trx: Transaction<DB>,
  personId: string,
  systemId: string,
): Promise<void> {
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`dopusk.person_system_access:${personId}:${systemId}`}, 0))`.execute(
    trx,
  );
}

export function isAccountMissingInSnapshot(input: {
  readonly hasAccountDirectory: boolean;
  readonly systemHasAccountSnapshot: boolean | number;
  readonly inAccountSnapshot: boolean;
  readonly snapshotHasMembership: boolean | number;
}): boolean {
  return (
    input.hasAccountDirectory &&
    Boolean(input.systemHasAccountSnapshot) &&
    !input.inAccountSnapshot &&
    !input.snapshotHasMembership
  );
}

export function accountInSnapshot(eb: ExpressionBuilder<DB, "external_account" | "target_system">) {
  return eb.exists(
    eb
      .selectFrom("external_object")
      .select("id")
      .whereRef("system_id", "=", "external_account.system_id")
      .whereRef("external_id", "=", "external_account.external_id")
      .where("kind", "=", "account")
      .where("parent_external_id", "=", ""),
  );
}

export function systemHasAccountSnapshot(
  eb: ExpressionBuilder<DB, "external_account" | "target_system">,
) {
  return eb.exists(
    eb
      .selectFrom("external_object as snap_acc")
      .select("snap_acc.id")
      .whereRef("snap_acc.system_id", "=", "external_account.system_id")
      .where("snap_acc.kind", "=", "account"),
  );
}

export function snapshotHasMembership(
  eb: ExpressionBuilder<DB, "external_account" | "target_system">,
) {
  return eb.exists(
    eb
      .selectFrom("external_object as snap_mem")
      .select("snap_mem.id")
      .whereRef("snap_mem.system_id", "=", "external_account.system_id")
      .where("snap_mem.kind", "=", "membership")
      .where("snap_mem.external_id", "=", sql<string>`${sql.ref("external_account.external_id")}`),
  );
}

export async function findSystemIdsWithSelfUnlinkBlockers(
  db: SnapshotDb,
  personId: string,
  systemIds: readonly string[],
): Promise<ReadonlySet<string>> {
  const uniqueSystemIds = [...new Set(systemIds)];
  if (uniqueSystemIds.length === 0) {
    return new Set();
  }
  const rows = await db
    .selectFrom("access_grant")
    .innerJoin("entitlement", "entitlement.id", "access_grant.entitlement_id")
    .select("entitlement.system_id as system_id")
    .where("access_grant.person_id", "=", personId)
    .where("entitlement.system_id", "in", uniqueSystemIds)
    .where("access_grant.status", "in", [...SELF_UNLINK_BLOCKING_GRANT_STATUSES])
    .union(
      db
        .selectFrom("outbox_task")
        .select("system_id")
        .where("person_id", "=", personId)
        .where("system_id", "in", uniqueSystemIds)
        .where("status", "=", "queued")
        .where("operation", "in", [...SELF_UNLINK_BLOCKING_OUTBOX_OPERATIONS])
        .$narrowType<{ system_id: string }>(),
    )
    .execute();
  return new Set(rows.map((row) => row.system_id));
}

export async function hasSelfUnlinkBlockerInSystem(
  db: SnapshotDb,
  personId: string,
  systemId: string,
): Promise<boolean> {
  const blocked = await findSystemIdsWithSelfUnlinkBlockers(db, personId, [systemId]);
  return blocked.has(systemId);
}
