import type { CreateBundleRequestBody, RequestDetail } from "@dopusk/contract";
import type { DopuskDatabase } from "@dopusk/db";
import type { Actor } from "../actor";
import { AUDIT_ACTION, AUDIT_OBJECT_TYPE, auditedTransaction } from "../audit";
import { resolveRequestedLevel } from "../catalog/levels";
import { toTerm } from "../catalog/service";
import { findSystemConnection } from "../connector-schemas";
import { AppError, type ValidationIssue } from "../errors";
import { PERSON_COLUMNS, requireRequestPrincipal, toCaller } from "../requests/common";
import {
  notifyAwaitingApproval,
  notifyRecipient,
  notifySubmitted,
} from "../requests/notifications";
import { buildRequestDetail, stepsTotalOf } from "../requests/read";
import {
  mayKnowRecipientState,
  type RequestOptions,
  resolveRequestedUntil,
} from "../requests/service";
import { getEffectiveSettings, getSettings } from "../settings";
import { bundleTerm, isBundleRequestable } from "./term";

// A request for an access package: one item per access item of the package, all with the term of
// the package. The owners of each access item decide its item; the package is granted once every
// item has passed its steps.
export async function createBundleRequest(
  db: DopuskDatabase,
  actor: Actor | null,
  input: CreateBundleRequestBody,
  options: RequestOptions,
): Promise<RequestDetail> {
  const principal = requireRequestPrincipal(actor);
  const caller = toCaller(principal);
  return auditedTransaction(
    db,
    {
      actor: principal,
      clock: options.clock,
      correlationId: options.correlationId,
      logger: options.logger,
      secretValues: options.secretValues,
    },
    async ({ trx, audit: record, clock }) => {
      const now = clock.now();
      const settings = await getSettings(trx);
      const beneficiaryId = String(input.beneficiaryId ?? principal.personId);
      if (beneficiaryId !== String(principal.personId)) {
        if (settings.requestVisibility === "participants" && !caller.isAdmin) {
          throw new AppError("forbidden", "Requesting for another person is closed", {
            reason: "request_for_others_closed",
          });
        }
        if (!(await getEffectiveSettings(trx, principal)).requestForOthers) {
          throw new AppError("forbidden", "Requesting for another person is not allowed", {
            reason: "request_for_others_off",
          });
        }
      }
      // The recipient row lock serializes requests for one recipient, so two concurrent submissions
      // cannot both pass the open request check below.
      const beneficiary = await trx
        .selectFrom("person")
        .select([...PERSON_COLUMNS, "owner_id"])
        .where("id", "=", beneficiaryId)
        .forUpdate()
        .executeTakeFirst();
      if (beneficiary?.status !== "active") {
        throw new AppError("validation", "Request validation failed", {
          issues: [
            {
              path: "beneficiaryId",
              message: beneficiary ? "Person is not active" : "Person not found",
            },
          ],
        });
      }

      // The package and its access items are read under share locks: a concurrent change or
      // retirement either completes first or waits for this request, which it then cancels.
      const bundle = await trx
        .selectFrom("access_bundle")
        .selectAll()
        .where("id", "=", String(input.bundleId))
        .forShare()
        .executeTakeFirst();
      if (!bundle) {
        throw new AppError("validation", "Request validation failed", {
          issues: [{ path: "bundleId", message: "Access package not found" }],
        });
      }
      const components = await trx
        .selectFrom("access_bundle_item")
        .innerJoin("entitlement", "entitlement.id", "access_bundle_item.entitlement_id")
        .innerJoin("target_system", "target_system.id", "entitlement.system_id")
        .select([
          "access_bundle_item.entitlement_id",
          "access_bundle_item.level as bundle_level",
          "entitlement.name",
          "entitlement.external_ref",
          "entitlement.retired_at",
          "entitlement.term_policy",
          "entitlement.default_term_days",
          "entitlement.max_term_days",
          "entitlement.approval_class",
          "entitlement.approvals_required",
          "target_system.connector_type",
          "target_system.code as system_code",
        ])
        .where("access_bundle_item.bundle_id", "=", bundle.id)
        .orderBy("access_bundle_item.entitlement_id")
        .forShare("entitlement")
        .execute();
      if (components.length === 0 || !isBundleRequestable(bundle, components)) {
        throw new AppError("validation", "This access package cannot be requested", {
          reason: "bundle_not_requestable",
          issues: [{ path: "bundleId", message: "bundle_not_requestable" }],
        });
      }

      const issues: ValidationIssue[] = [];
      const term = resolveRequestedUntil(
        input,
        bundleTerm(components.map((component) => toTerm(component, settings))),
        now,
        "",
      );
      if ("issue" in term) {
        issues.push(term.issue);
      }
      const items = components.map((component) => ({
        component,
        level: resolveRequestedLevel(
          component,
          component.bundle_level ?? undefined,
          findSystemConnection(
            options.config?.systems,
            component.system_code,
            component.connector_type,
          ),
        ),
      }));
      if (items.some((item) => item.level === undefined)) {
        issues.push({ path: "bundleId", message: "level_not_allowed" });
      }
      const justification = input.justification?.trim() ?? "";
      const privileged = components.some((component) => component.approval_class === "privileged");
      if (justification === "" && (settings.justification === "always" || privileged)) {
        issues.push({ path: "justification", message: "Justification is required" });
      }
      if ("issue" in term || issues.length > 0) {
        throw new AppError("validation", "Request validation failed", { issues });
      }

      const [held, open] = await Promise.all([
        trx
          .selectFrom("bundle_grant")
          .select("id")
          .where("person_id", "=", beneficiaryId)
          .where("bundle_id", "=", bundle.id)
          .where("status", "=", "active")
          .executeTakeFirst(),
        trx
          .selectFrom("request")
          .select("request.id")
          .where("request.beneficiary_id", "=", beneficiaryId)
          .where("request.bundle_id", "=", bundle.id)
          .where((eb) =>
            eb.exists(
              eb
                .selectFrom("request_item")
                .select("request_item.id")
                .whereRef("request_item.request_id", "=", "request.id")
                .where("request_item.kind", "=", "grant")
                .where("request_item.status", "=", "pending"),
            ),
          )
          .executeTakeFirst(),
      ]);
      if (held || open) {
        if (!mayKnowRecipientState(settings, caller, beneficiaryId, beneficiary.owner_id)) {
          throw new AppError("conflict", "The request cannot be sent for this person", {
            reason: "request_unavailable",
          });
        }
        throw held
          ? new AppError("conflict", "The person already has this access package", {
              reason: "bundle_already_granted",
              bundleGrantId: Number(held.id),
            })
          : new AppError("conflict", "The access package is already requested", {
              reason: "already_requested",
              requestId: Number(open?.id),
            });
      }

      const request = await trx
        .insertInto("request")
        .values({
          kind: "access",
          author_id: String(principal.personId),
          beneficiary_id: beneficiaryId,
          bundle_id: bundle.id,
          justification,
          created_at: now,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      const inserted = await trx
        .insertInto("request_item")
        .values(
          items.map((item) => ({
            request_id: request.id,
            entitlement_id: item.component.entitlement_id,
            requested_until: term.until,
            level: item.level ?? null,
          })),
        )
        .returningAll()
        .execute();

      const requester = await trx
        .selectFrom("person")
        .select(PERSON_COLUMNS)
        .where("id", "=", request.author_id)
        .executeTakeFirstOrThrow();
      const componentOf = new Map(
        components.map((component) => [component.entitlement_id, component]),
      );
      const notifiable = inserted.map((item) => {
        const component = componentOf.get(item.entitlement_id);
        return {
          id: item.id,
          entitlementName: component?.name ?? "",
          requestedUntil: item.requested_until,
          stepsTotal: component ? stepsTotalOf(component, settings) : 1,
        };
      });
      const receipt = await record({
        action: AUDIT_ACTION.REQUEST_SENT,
        objectType: AUDIT_OBJECT_TYPE.REQUEST,
        objectId: Number(request.id),
        details: {
          beneficiaryId: Number(beneficiaryId),
          personName: beneficiary.full_name,
          bundleId: Number(bundle.id),
          bundleName: bundle.name,
          items: notifiable.map((item) => ({
            itemId: Number(item.id),
            entitlementName: item.entitlementName,
            requestedUntil: item.requestedUntil?.toISOString() ?? null,
          })),
        },
      });
      await notifyAwaitingApproval(
        trx,
        options.notify,
        { id: request.id, requesterName: requester.full_name },
        notifiable,
        clock,
      );
      await notifySubmitted(trx, options.notify, {
        id: request.id,
        authorId: Number(request.author_id),
        beneficiaryName: beneficiary.full_name,
        resources: notifiable.map((item) => item.entitlementName),
        requestedAt: now,
      });
      if (beneficiaryId !== request.author_id) {
        await notifyRecipient(
          trx,
          options.notify,
          {
            id: request.id,
            beneficiaryId: Number(beneficiaryId),
            requesterName: requester.full_name,
          },
          notifiable,
          now,
        );
      }

      return { result: await buildRequestDetail(trx, request, caller), audit: receipt };
    },
  );
}
