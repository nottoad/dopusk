import type { SystemConfig } from "@dopusk/config";
import { type ChangeGrantLevelBody, externalRefSchema, type RequestDetail } from "@dopusk/contract";
import type { DopuskDatabase } from "@dopusk/db";
import type { Actor } from "../actor";
import { type AuditLogger, auditedTransaction } from "../audit";
import { isBelowInherited, loadCoverageGraph, loadCoveringGrants } from "../catalog/coverage";
import { catalogAccessLevels } from "../catalog/levels";
import type { Clock } from "../clock";
import { findSystemConnection, getConnectorSchema } from "../connector-schemas";
import { AppError } from "../errors";
import type { OutboxService } from "../outbox";
import { requireUser, toCaller } from "../requests/common";
import type { AwaitingApprovalNotifier } from "../requests/notifications";
import { stepsTotalOf } from "../requests/read";
import { getSettings } from "../settings";
import { grantChangeAuthority, submitGrantChange } from "./change";
import { assertKeepsGitLabGroupOwner } from "./gitlab-owner";
import { normalizeGrantId } from "./service";
import { assertDirectlyManaged } from "./sources";

interface LevelChangeOptions {
  clock?: Clock;
  systems?: readonly SystemConfig[];
  correlationId?: string;
  logger?: AuditLogger;
  secretValues?: readonly string[];
  outbox: OutboxService;
  notify: AwaitingApprovalNotifier;
}

export async function requestGrantLevelChange(
  db: DopuskDatabase,
  actor: Actor | null,
  grantId: number,
  body: ChangeGrantLevelBody,
  options: LevelChangeOptions,
): Promise<RequestDetail> {
  const user = requireUser(actor);
  const id = normalizeGrantId(grantId);
  return auditedTransaction(
    db,
    { ...options, actor: user },
    async ({ trx, audit: record, clock }) => {
      const grant = await trx
        .selectFrom("access_grant")
        .selectAll()
        .where("id", "=", id)
        .forUpdate()
        .executeTakeFirst();
      if (!grant) {
        throw new AppError("not_found", "Grant not found");
      }
      const entitlement = await trx
        .selectFrom("entitlement")
        .innerJoin("target_system", "target_system.id", "entitlement.system_id")
        .selectAll("entitlement")
        .select(["target_system.connector_type", "target_system.code as system_code"])
        .where("entitlement.id", "=", grant.entitlement_id)
        .forUpdate("entitlement")
        .executeTakeFirstOrThrow();
      const authority = await grantChangeAuthority(trx, user, grant, entitlement.system_id);
      if (!authority.isHolder && !authority.managesAccess) {
        throw new AppError(
          "forbidden",
          "Only the holder, owner, or admin can request a level change",
          {
            reason: "owner_or_admin_required",
          },
        );
      }
      const now = clock.now();
      if (grant.status !== "active" || (grant.expires_at !== null && grant.expires_at <= now)) {
        throw new AppError("conflict", "Grant is no longer active", { reason: "grant_not_active" });
      }
      await assertDirectlyManaged(trx, grant.id);
      if (entitlement.retired_at !== null) {
        throw new AppError("conflict", "Access is retired", { reason: "already_retired" });
      }
      const connection = findSystemConnection(
        options.systems,
        entitlement.system_code,
        entitlement.connector_type,
      );
      const policy = catalogAccessLevels(
        entitlement.connector_type,
        entitlement.external_ref,
        connection,
      );
      if (!policy?.levels.includes(body.level)) {
        throw new AppError("validation", "Level is not allowed for this access", {
          reason: "level_not_allowed",
          issues: [{ path: "level", message: "level_not_allowed" }],
        });
      }
      if (grant.level === body.level) {
        throw new AppError("validation", "Grant already has that level", {
          reason: "level_unchanged",
          issues: [{ path: "level", message: "level_unchanged" }],
        });
      }
      const settings = await getSettings(trx);
      if (entitlement.connector_type === "gitlab") {
        const graph = await loadCoverageGraph(trx, [entitlement.system_id], options.systems);
        const { all, visible } = await loadCoveringGrants(
          trx,
          graph,
          [entitlement],
          grant.person_id,
          now,
          settings,
          toCaller(user),
        );
        if (isBelowInherited(graph, entitlement.id, body.level, all.get(entitlement.id))) {
          const canSeeLevel = isBelowInherited(
            graph,
            entitlement.id,
            body.level,
            visible.get(entitlement.id),
          );
          if (!canSeeLevel) {
            throw new AppError("conflict", "The level cannot be requested for this person", {
              reason: "request_unavailable",
            });
          }
          throw new AppError("validation", "The level is below the inherited access level", {
            reason: "level_below_inherited",
            issues: [{ path: "level", message: "level_below_inherited" }],
          });
        }
      }
      const justification = body.justification?.trim() ?? "";
      if (
        !justification &&
        (settings.justification === "always" || entitlement.approval_class === "privileged")
      ) {
        throw new AppError("validation", "Justification is required", {
          issues: [{ path: "justification", message: "Justification is required" }],
        });
      }
      const ref = externalRefSchema.parse(entitlement.external_ref);
      const ladder =
        getConnectorSchema(entitlement.connector_type, connection)?.levels?.(ref.object) ?? [];
      const levelIndex = ladder.indexOf(body.level);
      const downgrade =
        grant.level !== null && levelIndex >= 0 && ladder.indexOf(grant.level) > levelIndex;
      if (body.level !== "owner") await assertKeepsGitLabGroupOwner(trx, grant);
      const peerApproval = downgrade && authority.peerApproval;
      return submitGrantChange(
        trx,
        {
          actor: user,
          grant,
          entitlementName: entitlement.name,
          justification,
          kind: "level",
          level: body.level,
          immediate: downgrade && authority.managesAccess && !peerApproval,
          peerApproval,
          stepsTotal: peerApproval ? 1 : stepsTotalOf(entitlement, settings),
        },
        { clock, record, notify: options.notify, outbox: options.outbox },
      );
    },
  );
}
