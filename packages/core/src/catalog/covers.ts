import type { SystemConfig } from "@dopusk/config";
import type { SetEntitlementCoversBody, SetEntitlementCoversResponse } from "@dopusk/contract";
import type { DopuskDatabase } from "@dopusk/db";
import { sql } from "kysely";
import type { Actor } from "../actor";
import { AUDIT_ACTION, AUDIT_OBJECT_TYPE, auditedTransaction } from "../audit";
import { requireAdmin } from "../auth";
import { AppError } from "../errors";
import { coverDetails, isLinked, loadCoverageGraph } from "./coverage";
import type { CatalogOptions } from "./service";

type CoverOptions = Pick<CatalogOptions, "clock" | "correlationId" | "logger" | "secretValues"> & {
  systems?: readonly SystemConfig[];
};

export async function setEntitlementCovers(
  db: DopuskDatabase,
  actor: Actor | null,
  id: number,
  body: SetEntitlementCoversBody,
  options: CoverOptions = {},
): Promise<SetEntitlementCoversResponse> {
  const admin = requireAdmin(actor);
  return auditedTransaction(db, { ...options, actor: admin }, async ({ trx, audit, clock }) => {
    await sql`SELECT pg_advisory_xact_lock(hashtext('dopusk.setting.hierarchy'))`.execute(trx);
    await trx
      .selectFrom("person")
      .select("id")
      .where("id", "=", String(admin.personId))
      .forKeyShare()
      .executeTakeFirstOrThrow();
    const from = String(id);
    const desired = new Set(body.entitlementIds.map(String));
    const locked = await trx
      .selectFrom("entitlement")
      .select(["id", "system_id", "name", "code"])
      .where("id", "in", [...new Set([from, ...desired])])
      .orderBy("id")
      .forUpdate()
      .execute();
    const entitlement = locked.find((row) => row.id === from);
    if (!entitlement) throw new AppError("not_found", "Entitlement not found");

    const graph = await loadCoverageGraph(trx, [entitlement.system_id], options.systems);
    const issues = body.entitlementIds.flatMap((targetId, index) => {
      const to = String(targetId);
      let reason: string | undefined;
      if (from === to) {
        reason = "cover_self";
      } else if (!graph.positions.has(to)) {
        reason = "cover_other_system";
      } else if (graph.ladders.has(from) || graph.ladders.has(to)) {
        reason = "cover_has_levels";
      } else if (
        !isLinked(graph.inferred, from, to) &&
        (isLinked(graph.inferred, to, from) || isLinked(graph.links, to, from))
      ) {
        reason = "cover_reverse_link";
      }
      return reason ? [{ path: `entitlementIds.${index}`, message: reason }] : [];
    });
    if (issues.length > 0) {
      throw new AppError("validation", "Invalid coverage links", { issues });
    }

    const before = coverDetails(graph, from);
    const modes = new Map<string, "add" | "remove">();
    for (const to of desired) {
      if (!isLinked(graph.inferred, from, to)) modes.set(to, "add");
    }
    for (const { from: covering, to } of graph.inferred.values()) {
      if (covering.id === from && !desired.has(to.id)) modes.set(to.id, "remove");
    }
    const current = new Map(
      graph.adjustments
        .filter((row) => row.entitlement_id === from)
        .map((row) => [row.covered_id, row.mode]),
    );
    const deleted = [...current].flatMap(([to, mode]) => {
      const dormant = mode === "remove" && !isLinked(graph.inferred, from, to);
      return modes.has(to) || dormant ? [] : [to];
    });
    const created = [...modes].filter(([to, mode]) => current.get(to) !== mode);
    if (deleted.length > 0) {
      await trx
        .deleteFrom("entitlement_cover")
        .where("entitlement_id", "=", from)
        .where("covered_id", "in", deleted)
        .execute();
    }
    if (created.length > 0) {
      await trx
        .insertInto("entitlement_cover")
        .values(
          created.map(([to, mode]) => ({
            entitlement_id: from,
            covered_id: to,
            mode,
            created_at: clock.now(),
            created_by: String(admin.personId),
          })),
        )
        .onConflict((conflict) =>
          conflict.columns(["entitlement_id", "covered_id"]).doUpdateSet((eb) => ({
            mode: eb.ref("excluded.mode"),
            created_at: eb.ref("excluded.created_at"),
            created_by: eb.ref("excluded.created_by"),
          })),
        )
        .execute();
    }

    const covers = coverDetails(
      await loadCoverageGraph(trx, [entitlement.system_id], options.systems),
      from,
    );
    const receipt = await audit({
      action: AUDIT_ACTION.CATALOG_CHANGED,
      objectType: AUDIT_OBJECT_TYPE.ENTITLEMENT,
      objectId: id,
      details: {
        code: entitlement.code,
        name: entitlement.name,
        before: { covers: before },
        after: { covers },
      },
    });
    return { result: { entitlementId: id, covers }, audit: receipt };
  });
}
