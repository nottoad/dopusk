import type { SystemConfig } from "@dopusk/config";
import type { ExtendGrantBody, RequestDetail } from "@dopusk/contract";
import type { DopuskDatabase } from "@dopusk/db";
import type { Actor } from "../actor";
import { AUDIT_ACTION, AUDIT_OBJECT_TYPE, type AuditLogger, auditedTransaction } from "../audit";
import { toTerm } from "../catalog/service";
import type { Clock } from "../clock";
import { AppError, type ValidationIssue } from "../errors";
import { assertNoOpenGrantChange } from "../grants/change";
import { assertKeepsGitLabGroupOwner } from "../grants/gitlab-owner";
import { normalizeGrantId } from "../grants/service";
import { assertDirectlyManaged } from "../grants/sources";
import { callerOf, PERSON_COLUMNS, requireUser } from "../requests/common";
import { notifyAwaitingApproval, type RequestNotifier } from "../requests/notifications";
import { buildRequestDetail, stepsTotalOf } from "../requests/read";
import { getSettings } from "../settings";
import { assertExtensionIamSubject } from "./iam-subject";

export interface ExtensionRequestOptions {
  clock?: Clock;
  correlationId?: string;
  logger?: AuditLogger;
  secretValues?: readonly string[];
  systems?: readonly SystemConfig[];
  identitySystemCode?: string;
  notify: RequestNotifier;
}

const DAY_MS = 24 * 60 * 60 * 1000;

export async function requestExtension(
  db: DopuskDatabase,
  actor: Actor | null,
  grantId: number,
  body: ExtendGrantBody,
  options: ExtensionRequestOptions,
): Promise<RequestDetail> {
  const user = requireUser(actor);
  const id = normalizeGrantId(grantId);

  return auditedTransaction(
    db,
    {
      actor: user,
      clock: options.clock,
      correlationId: options.correlationId,
      logger: options.logger,
      secretValues: options.secretValues,
    },
    async ({ trx, audit: record, clock }) => {
      const now = clock.now();
      // The grant row lock serializes extension requests for one grant: two concurrent
      // submissions cannot both pass the pending-item check below.
      const grant = await trx
        .selectFrom("access_grant")
        .selectAll()
        .where("id", "=", id)
        .forUpdate()
        .executeTakeFirst();
      if (!grant) {
        throw new AppError("not_found", "Grant not found");
      }
      if (grant.person_id !== String(user.personId)) {
        throw new AppError("forbidden", "Only the grant holder can request an extension", {
          reason: "holder_only",
        });
      }
      if (grant.status === "active") {
        await assertDirectlyManaged(trx, grant.id);
      }
      // The entitlement row lock orders this against retirement of the access.
      const entitlement = await trx
        .selectFrom("entitlement")
        .selectAll()
        .where("id", "=", grant.entitlement_id)
        .forUpdate()
        .executeTakeFirstOrThrow();
      const [settings, person] = await Promise.all([
        getSettings(trx),
        trx
          .selectFrom("person")
          .select(PERSON_COLUMNS)
          .where("id", "=", grant.person_id)
          .executeTakeFirstOrThrow(),
      ]);
      const term = toTerm(entitlement, settings);

      const issues: ValidationIssue[] = [];
      if (grant.status !== "active") {
        issues.push({ path: "id", message: "Grant is not active" });
      }
      if (grant.expires_at === null) {
        issues.push({ path: "id", message: "Grant has no expiry" });
      } else if (grant.expires_at.getTime() <= now.getTime()) {
        issues.push({ path: "id", message: "Grant has expired" });
      } else if (
        grant.expires_at.getTime() - now.getTime() >
        settings.extensionWindowDays * DAY_MS
      ) {
        issues.push({ path: "id", message: "Extension window is not open yet" });
      }
      if (entitlement.retired_at !== null) {
        issues.push({ path: "id", message: "Access is retired" });
      }
      const until = new Date(body.requestedUntil);
      if (Number.isNaN(until.getTime())) {
        issues.push({ path: "requestedUntil", message: "Expiry date is invalid" });
      } else if (until.getTime() <= now.getTime()) {
        issues.push({ path: "requestedUntil", message: "Expiry date must be in the future" });
      } else if (
        term.maxDays !== undefined &&
        Math.floor((until.getTime() - now.getTime()) / DAY_MS) > term.maxDays
      ) {
        issues.push({
          path: "requestedUntil",
          message: `Duration exceeds the maximum of ${term.maxDays} days`,
        });
      }
      const justification = body.justification?.trim() ?? "";
      if (
        justification === "" &&
        (settings.justification === "always" || entitlement.approval_class === "privileged")
      ) {
        issues.push({ path: "justification", message: "Justification is required" });
      }
      if (issues.length > 0) {
        throw new AppError("validation", "Request validation failed", { issues });
      }

      await assertKeepsGitLabGroupOwner(trx, grant);
      await assertExtensionIamSubject(trx, {
        personId: grant.person_id,
        systemIds: [entitlement.system_id],
        systems: options.systems,
        identitySystemCode: options.identitySystemCode,
      });
      await assertNoOpenGrantChange(trx, grant.id);

      const request = await trx
        .insertInto("request")
        .values({
          kind: "access",
          author_id: String(user.personId),
          beneficiary_id: String(user.personId),
          justification,
          created_at: now,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      const item = await trx
        .insertInto("request_item")
        .values({
          request_id: request.id,
          entitlement_id: grant.entitlement_id,
          kind: "extension",
          grant_id: grant.id,
          level: grant.level,
          requested_until: until,
        })
        .returningAll()
        .executeTakeFirstOrThrow();

      await notifyAwaitingApproval(
        trx,
        options.notify,
        { id: request.id, requesterName: person.full_name },
        [
          {
            id: item.id,
            entitlementName: entitlement.name,
            requestedUntil: until,
            stepsTotal: stepsTotalOf(entitlement, settings),
          },
        ],
        clock,
      );

      const receipt = await record({
        action: AUDIT_ACTION.REQUEST_SENT,
        objectType: AUDIT_OBJECT_TYPE.REQUEST,
        objectId: Number(request.id),
        details: {
          beneficiaryId: Number(person.id),
          personName: person.full_name,
          items: [
            {
              itemId: Number(item.id),
              kind: "extension",
              entitlementName: entitlement.name,
              grantId: Number(grant.id),
              requestedUntil: until.toISOString(),
            },
          ],
        },
      });

      return {
        result: await buildRequestDetail(trx, request, callerOf(user)),
        audit: receipt,
      };
    },
  );
}
