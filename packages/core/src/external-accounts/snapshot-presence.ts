import type { SystemConfig } from "@dopusk/config";
import type { DB } from "@dopusk/db";
import { type ExpressionBuilder, sql } from "kysely";
import { findSystemConnection, getConnectorSchema } from "../connector-schemas";

export function hasAccountDirectory(
  connectorType: string,
  systemCode: string,
  systems?: readonly SystemConfig[],
): boolean {
  const connection = findSystemConnection(systems, systemCode, connectorType);
  const schema = getConnectorSchema(connectorType, connection);
  return schema?.accountDirectory !== "derived";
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
