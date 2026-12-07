import { type AppConfig, systemClock } from "@dopusk/config";
import type {
  HierarchyPatch,
  HierarchyPreviewResponse,
  HierarchyPreviewSystem,
} from "@dopusk/contract";
import type { DopuskDatabase } from "@dopusk/db";
import { sql } from "kysely";
import type { Actor } from "../actor";
import { requireAdmin } from "../auth";
import type { Clock } from "../clock";
import { getConnectorSchema } from "../connector-schemas";
import {
  mergeHierarchySettings,
  readHierarchySettings,
  validateHierarchyPatch,
} from "../settings/hierarchy";
import type { SettingReadLogger } from "../settings/read-key";
import { inferNamingHierarchy } from "./naming";

export async function previewHierarchy(
  db: DopuskDatabase,
  actor: Actor | null,
  config: AppConfig,
  input: HierarchyPatch,
  options: { clock?: Clock; logger?: SettingReadLogger } = {},
): Promise<HierarchyPreviewResponse> {
  requireAdmin(actor);
  const patch = validateHierarchyPatch(config, input);
  const now = (options.clock ?? systemClock).now();
  return db
    .transaction()
    .setIsolationLevel("repeatable read")
    .setAccessMode("read only")
    .execute(async (trx) => {
      const { settings: current } = await readHierarchySettings(trx, options.logger);
      const proposed = mergeHierarchySettings(current, patch);
      const systems = config.systems.filter(
        ({ code, type, connection }) =>
          Object.hasOwn(patch.systems ?? {}, code) ||
          (patch.levels !== undefined &&
            Object.hasOwn(proposed.systems, code) &&
            (proposed.systems[code]?.patterns.length ?? 0) > 0 &&
            getConnectorSchema(type, connection)?.namingPath !== undefined),
      );
      if (systems.length === 0) return { systems: [] };

      const entitlements = await trx
        .selectFrom("entitlement")
        .innerJoin("target_system", "target_system.id", "entitlement.system_id")
        .select([
          "target_system.code as system",
          "entitlement.id",
          "entitlement.code",
          "entitlement.name",
          "entitlement.external_ref",
        ])
        .where(
          "target_system.code",
          "in",
          systems.map(({ code }) => code),
        )
        .orderBy("entitlement.id")
        .execute();

      const previews: HierarchyPreviewSystem[] = [];
      const coveringIds = new Set<number>();
      for (const { code, type, connection } of systems) {
        const items = entitlements.filter((item) => item.system === code);
        const connector = getConnectorSchema(type, connection);
        const before = inferNamingHierarchy(
          items,
          connector,
          current.systems[code]?.patterns ?? [],
          current.levels,
        );
        const after = inferNamingHierarchy(
          items,
          connector,
          proposed.systems[code]?.patterns ?? [],
          proposed.levels,
        );
        const added = [...after.pairs].flatMap(([key, pair]) =>
          before.pairs.has(key) ? [] : [pair],
        );
        const removed = [...before.pairs].flatMap(([key, pair]) =>
          after.pairs.has(key) ? [] : [pair],
        );
        for (const { entitlementId } of added) {
          coveringIds.add(entitlementId);
        }
        previews.push({
          code,
          positions: after.positions,
          groups: after.groups,
          diff: { added, removed },
          affectedPeople: 0,
        });
      }

      if (coveringIds.size > 0) {
        const counts = await trx
          .selectFrom("access_grant")
          .innerJoin("entitlement", "entitlement.id", "access_grant.entitlement_id")
          .innerJoin("target_system", "target_system.id", "entitlement.system_id")
          .select("target_system.code")
          .select((eb) => eb.fn.count<string>("access_grant.person_id").distinct().as("count"))
          .where(
            "access_grant.entitlement_id",
            "=",
            sql<string>`ANY(${[...coveringIds]}::bigint[])`,
          )
          .where("access_grant.status", "=", "active")
          .where("access_grant.valid_from", "<=", now)
          .where((eb) =>
            eb.or([
              eb("access_grant.expires_at", "is", null),
              eb("access_grant.expires_at", ">", now),
            ]),
          )
          .groupBy("target_system.code")
          .execute();
        const peopleBySystem = new Map(counts.map(({ code, count }) => [code, Number(count)]));
        for (const preview of previews) {
          preview.affectedPeople = peopleBySystem.get(preview.code) ?? 0;
        }
      }
      return { systems: previews };
    });
}
