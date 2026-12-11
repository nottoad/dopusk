import type { RevokeGrantBody, RevokeGrantResponse } from "@dopusk/contract";
import type { DopuskDatabase } from "@dopusk/db";
import type { Actor } from "../actor";
import { AUDIT_ACTION, AUDIT_OBJECT_TYPE, type AuditLogger, auditedTransaction } from "../audit";
import type { UserActor } from "../auth";
import type { Clock } from "../clock";
import { AppError } from "../errors";
import {
  cancelPendingGrantChanges,
  ExtensionBusyError,
  type ExtensionNotifier,
  waitForExtensionHolders,
} from "../extension";
import type { OutboxService } from "../outbox";
import { grantChangeAuthority, submitGrantChange } from "./change";
import { assertKeepsGitLabGroupOwner } from "./gitlab-owner";
import { normalizeGrantId } from "./service";
import { cancelUndeliveredItems } from "./undelivered";

const MAX_EXTENSION_BUSY_ATTEMPTS = 3;

export interface RevokeGrantOptions {
  clock?: Clock;
  correlationId?: string;
  logger?: AuditLogger;
  secretValues?: readonly string[];
  outbox: OutboxService;
  notify: ExtensionNotifier;
}

function normalizeComment(comment: string | undefined): string | undefined {
  const trimmed = comment?.trim();
  return trimmed ? trimmed : undefined;
}

export async function revokeGrant(
  db: DopuskDatabase,
  actor: Actor | null,
  grantId: number,
  body: RevokeGrantBody,
  options: RevokeGrantOptions,
): Promise<RevokeGrantResponse> {
  if (!actor) {
    throw new AppError("unauthenticated", "Authentication required");
  }
  if (actor.kind !== "user") {
    throw new AppError("forbidden", "User session required", { reason: "session_required" });
  }
  const id = normalizeGrantId(grantId);

  // A revocation commits only with every pending extension of the grant cancelled: when one is
  // held by a concurrent decision, the attempt rolls back, waits for that decision and runs again.
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await revokeGrantOnce(db, actor, id, body, options);
    } catch (error) {
      if (!(error instanceof ExtensionBusyError)) {
        throw error;
      }
      if (attempt >= MAX_EXTENSION_BUSY_ATTEMPTS) {
        throw new AppError("conflict", "A pending extension of the grant is being decided");
      }
      await waitForExtensionHolders(db, error);
    }
  }
}

async function revokeGrantOnce(
  db: DopuskDatabase,
  actor: UserActor,
  id: string,
  body: RevokeGrantBody,
  options: RevokeGrantOptions,
): Promise<RevokeGrantResponse> {
  return auditedTransaction<RevokeGrantResponse>(
    db,
    {
      actor,
      clock: options.clock,
      correlationId: options.correlationId,
      logger: options.logger,
      secretValues: options.secretValues,
    },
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

      const [entitlement, person] = await Promise.all([
        trx
          .selectFrom("entitlement")
          .innerJoin("target_system", "target_system.id", "entitlement.system_id")
          .select((eb) => [
            "entitlement.id",
            "entitlement.system_id",
            "entitlement.code",
            "entitlement.name",
            eb.ref("target_system.code").as("system_code"),
            eb.ref("target_system.name").as("system_name"),
          ])
          .where("entitlement.id", "=", grant.entitlement_id)
          .executeTakeFirstOrThrow(),
        trx
          .selectFrom("person")
          .select(["id", "login", "full_name", "owner_id"])
          .where("id", "=", grant.person_id)
          .executeTakeFirstOrThrow(),
      ]);

      const authority = await grantChangeAuthority(trx, actor, grant, entitlement.system_id);
      const isHolder = authority.isHolder || person.owner_id === String(actor.personId);
      const { managesAccess, peerApproval } = authority;

      if (!managesAccess && !isHolder) {
        throw new AppError("forbidden", "You do not have permission to revoke this grant", {
          reason: "revoke_not_allowed",
        });
      }

      let revokeReason: "given_up" | "manual";
      if (body.giveUp === true) {
        if (!isHolder) {
          throw new AppError("validation", "Only the grant holder can give up access", {
            issues: [{ path: "giveUp", message: "Only the grant holder can give up access" }],
          });
        }
        revokeReason = "given_up";
      } else {
        if (!managesAccess) {
          throw new AppError("forbidden", "Holders must revoke their own access with giveUp", {
            reason: "give_up_only",
          });
        }
        revokeReason = "manual";
      }

      const comment = normalizeComment(body.comment);
      if (revokeReason === "manual" && comment === undefined) {
        throw new AppError("validation", "Comment is required for manual revocation", {
          issues: [{ path: "comment", message: "Comment is required" }],
        });
      }

      if (grant.status !== "active" && grant.status !== "pending") {
        throw new AppError("conflict", "Only active or pending grants can be revoked", {
          reason: "grant_not_active",
        });
      }

      await assertKeepsGitLabGroupOwner(trx, grant);

      if (peerApproval) {
        const { result, audit } = await submitGrantChange(
          trx,
          {
            actor,
            grant,
            kind: "revocation",
            entitlementName: entitlement.name,
            justification: comment ?? "",
            peerApproval: true,
            stepsTotal: 1,
          },
          { clock, record, notify: options.notify, outbox: options.outbox },
        );
        return {
          result: {
            id: Number(grant.id),
            status: grant.status,
            revokeReason,
            requestId: result.id,
          },
          audit,
        };
      }

      await trx
        .updateTable("access_grant")
        .set({ status: "revoking", revoke_reason: revokeReason })
        .where("id", "=", grant.id)
        .execute();

      await options.outbox.enqueue(trx, {
        operation: "sync_grant",
        grantId: grant.id,
        grantStatus: "revoking",
        expiresAt: grant.expires_at,
        requestedBy: actor.personId,
      });

      await cancelPendingGrantChanges(trx, grant.id, {
        now: clock.now(),
        notify: options.notify,
        record,
      });
      await cancelUndeliveredItems(trx, [grant.id], "grant_revoked", {
        now: clock.now(),
        record,
        ...(comment !== undefined ? { comment } : {}),
      });

      const receipt = await record({
        action: AUDIT_ACTION.GRANT_REVOKED,
        objectType: AUDIT_OBJECT_TYPE.ACCESS_GRANT,
        objectId: Number(grant.id),
        details: {
          systemCode: entitlement.system_code,
          systemName: entitlement.system_name,
          entitlementId: Number(entitlement.id),
          entitlementCode: entitlement.code,
          entitlementName: entitlement.name,
          personId: Number(person.id),
          personLogin: person.login,
          personName: person.full_name,
          status: "revoking",
          reason: revokeReason,
          ...(comment !== undefined ? { comment } : {}),
        },
      });

      return {
        result: {
          id: Number(grant.id),
          status: "revoking",
          revokeReason,
        },
        audit: receipt,
      };
    },
  );
}
