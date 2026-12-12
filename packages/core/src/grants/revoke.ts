import type { SystemConfig } from "@dopusk/config";
import type { RevokeGrantBody, RevokeGrantResponse } from "@dopusk/contract";
import type { DopuskDatabase } from "@dopusk/db";
import type { Actor } from "../actor";
import { type AuditLogger, type AuditReceipt, auditedTransaction } from "../audit";
import type { UserActor } from "../auth";
import type { Clock } from "../clock";
import { AppError } from "../errors";
import { ExtensionBusyError, type ExtensionNotifier, waitForExtensionHolders } from "../extension";
import type { OutboxService } from "../outbox";
import { grantChangeAuthority, submitGrantChange } from "./change";
import { assertKeepsGitLabGroupOwner } from "./gitlab-owner";
import { normalizeGrantId } from "./service";
import { bundleHolders, releaseSources } from "./sources";

const MAX_EXTENSION_BUSY_ATTEMPTS = 3;

export interface RevokeGrantOptions {
  clock?: Clock;
  correlationId?: string;
  logger?: AuditLogger;
  secretValues?: readonly string[];
  outbox: OutboxService;
  notify: ExtensionNotifier;
  systems?: readonly SystemConfig[];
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
          .select(["system_id", "name"])
          .where("id", "=", grant.entitlement_id)
          .executeTakeFirstOrThrow(),
        trx
          .selectFrom("person")
          .select("owner_id")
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

      // Giving up drops only the holder's own request; an access package keeps the grant going.
      // An owner or admin revocation takes the access away whatever holds it.
      let scope: "all" | "direct" = "all";
      if (revokeReason === "given_up" && (await bundleHolders(trx, grant.id)).length > 0) {
        const direct = await trx
          .selectFrom("access_grant_source")
          .select("id")
          .where("grant_id", "=", grant.id)
          .where("bundle_grant_id", "is", null)
          .where("released_at", "is", null)
          .executeTakeFirst();
        if (!direct) {
          throw new AppError("conflict", "The access is managed by an access package", {
            reason: "bundle_managed",
          });
        }
        scope = "direct";
      }

      const receipts: AuditReceipt[] = [];
      const released = await releaseSources(
        trx,
        {
          grantId: grant.id,
          scope,
          cause: { reason: revokeReason, ...(comment !== undefined ? { comment } : {}) },
        },
        {
          now: clock.now(),
          clock,
          record: async (input) => {
            const receipt = await record(input);
            receipts.push(receipt);
            return receipt;
          },
          outbox: options.outbox,
          requestedBy: actor.personId,
          notify: options.notify,
          systems: options.systems,
        },
      );
      const heldBy = released.status === "revoking" ? [] : await bundleHolders(trx, grant.id);
      const [first, ...rest] = receipts;
      if (!first) {
        throw new AppError("internal", "Revocation recorded no audit event");
      }

      return {
        result: {
          id: Number(grant.id),
          status: released.status as RevokeGrantResponse["status"],
          revokeReason,
          ...(heldBy.length > 0 ? { heldBy } : {}),
        },
        audits: [first, ...rest],
      };
    },
  );
}
