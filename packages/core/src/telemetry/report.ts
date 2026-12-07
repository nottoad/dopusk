import type { AppConfig, ReconcileMode } from "@dopusk/config";
import {
  type UsageRange,
  type UsageReport,
  usageConnectorSchema,
  usageReportSchema,
} from "@dopusk/contract";
import { sql } from "kysely";
import { resolveEffectiveReconcileMode } from "../reconcile/mode";
import type { SettingsDb } from "../settings/service";

function range(count: number): UsageRange {
  if (count === 0) return "0";
  if (count <= 10) return "1-10";
  if (count <= 50) return "11-50";
  if (count <= 200) return "51-200";
  if (count <= 1000) return "201-1000";
  if (count <= 5000) return "1001-5000";
  return "5001+";
}

export async function buildUsageReport(
  db: SettingsDb,
  config: AppConfig,
  installationId: string,
): Promise<UsageReport> {
  const [sizes, connectorRows, modeRows] = await Promise.all([
    sql<{ people: string; systems: string; catalogItems: string; activeGrants: string }>`
      SELECT
        (SELECT count(*) FROM person WHERE status = 'active' AND kind <> 'service') AS people,
        (SELECT count(*) FROM target_system) AS systems,
        (SELECT count(*) FROM entitlement WHERE retired_at IS NULL) AS "catalogItems",
        (SELECT count(*) FROM access_grant WHERE status = 'active') AS "activeGrants"
    `.execute(db),
    db
      .selectFrom("target_system")
      .select("connector_type")
      .select(({ fn }) => fn.countAll<string>().as("count"))
      .groupBy("connector_type")
      .execute(),
    db
      .selectFrom("entitlement")
      .innerJoin("target_system", "target_system.id", "entitlement.system_id")
      .select(["target_system.code", "entitlement.reconcile_mode"])
      .select(({ fn }) => fn.countAll<string>().as("count"))
      .where("entitlement.retired_at", "is", null)
      .groupBy(["target_system.code", "entitlement.reconcile_mode"])
      .execute(),
  ]);
  const size = sizes.rows[0];
  if (!size) throw new Error("Usage counts are unavailable");

  const counts = new Map<string, number>();
  for (const row of connectorRows) {
    const connector = usageConnectorSchema.safeParse(row.connector_type);
    const key = connector.success ? connector.data : "other";
    counts.set(key, (counts.get(key) ?? 0) + Number(row.count));
  }
  const connectors: UsageReport["connectors"] = {};
  for (const key of usageConnectorSchema.options) {
    const count = counts.get(key);
    if (count !== undefined) connectors[key] = range(count);
  }

  const systemCeilings = new Map(
    config.systems.map((system) => [system.code, system.reconcileCeiling]),
  );
  const modes: Record<ReconcileMode, number> = { off: 0, observe: 0, enforce: 0 };
  for (const row of modeRows) {
    const { mode } = resolveEffectiveReconcileMode({
      entitlementMode: row.reconcile_mode,
      systemCeiling: systemCeilings.get(row.code),
      globalCeiling: config.reconcileCeiling,
    });
    modes[mode] += Number(row.count);
  }

  return usageReportSchema.parse({
    schema: 1,
    installationId,
    version: config.version,
    deployment: config.deployment,
    size: {
      people: range(Number(size.people)),
      systems: range(Number(size.systems)),
      catalogItems: range(Number(size.catalogItems)),
      activeGrants: range(Number(size.activeGrants)),
    },
    connectors,
    reconcile: {
      off: range(modes.off),
      observe: range(modes.observe),
      enforce: range(modes.enforce),
    },
  });
}
