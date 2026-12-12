import type { ExtendBundleGrantBody, RequestDetail } from "@dopusk/contract";
import type { DB, DopuskDatabase, RequestItem } from "@dopusk/db";
import type { Selectable, Transaction } from "kysely";
import type { Actor } from "../actor";
import { AUDIT_ACTION, AUDIT_OBJECT_TYPE, auditedTransaction } from "../audit";
import { toTerm } from "../catalog/service";
import { AppError, type ValidationIssue } from "../errors";
import { assertExtensionIamSubject } from "../extension/iam-subject";
import { assertNoOpenGrantChange } from "../grants/change";
import { recomputeGrant, type SourcesContext } from "../grants/sources";
import { callerOf, PERSON_COLUMNS, requireUser } from "../requests/common";
import { notifyAwaitingApproval } from "../requests/notifications";
import { buildRequestDetail, stepsTotalOf } from "../requests/read";
import { type RequestOptions, resolveRequestedUntil } from "../requests/service";
import { getSettings } from "../settings";
import type { BundleGrantRow } from "./grants";
import { bundleTerm } from "./term";

const DAY_MS = 24 * 60 * 60 * 1000;

function normalizeBundleGrantId(id: number): string {
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new AppError("not_found", "Access package grant not found");
  }
  return String(id);
}

// The grants a package grant still holds, locked in ID order.
async function lockLiveComponents(trx: Transaction<DB>, bundleGrantId: string) {
  return trx
    .selectFrom("access_grant")
    .innerJoin("entitlement", "entitlement.id", "access_grant.entitlement_id")
    .select([
      "access_grant.id",
      "access_grant.entitlement_id",
      "access_grant.level",
      "entitlement.system_id",
      "entitlement.name",
      "entitlement.term_policy",
      "entitlement.default_term_days",
      "entitlement.max_term_days",
      "entitlement.approval_class",
      "entitlement.approvals_required",
    ])
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom("access_grant_source")
          .select("access_grant_source.id")
          .whereRef("access_grant_source.grant_id", "=", "access_grant.id")
          .where("access_grant_source.bundle_grant_id", "=", bundleGrantId)
          .where("access_grant_source.released_at", "is", null),
      ),
    )
    .orderBy("access_grant.id")
    .forUpdate("access_grant")
    .execute();
}

// Whether a package grant may be extended now: active, with an expiry inside the extension window.
export function inExtensionWindow(
  bundleGrant: Pick<BundleGrantRow, "status" | "expires_at">,
  now: Date,
  windowDays: number,
): boolean {
  return (
    bundleGrant.status === "active" &&
    bundleGrant.expires_at !== null &&
    bundleGrant.expires_at.getTime() > now.getTime() &&
    bundleGrant.expires_at.getTime() - now.getTime() <= windowDays * DAY_MS
  );
}

// A request to extend a package: one extension item per access the package still holds, all with
// the new term of the package, decided like a package request.
export async function requestBundleExtension(
  db: DopuskDatabase,
  actor: Actor | null,
  bundleGrantId: number,
  body: ExtendBundleGrantBody,
  options: RequestOptions,
): Promise<RequestDetail> {
  const user = requireUser(actor);
  const id = normalizeBundleGrantId(bundleGrantId);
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
      // The package grant row lock serializes extension requests for one package grant.
      const bundleGrant = await trx
        .selectFrom("bundle_grant")
        .selectAll()
        .where("id", "=", id)
        .forUpdate()
        .executeTakeFirst();
      if (!bundleGrant) {
        throw new AppError("not_found", "Access package grant not found");
      }
      if (bundleGrant.person_id !== String(user.personId)) {
        throw new AppError("forbidden", "Only the holder can extend an access package", {
          reason: "holder_only",
        });
      }
      const components = await lockLiveComponents(trx, bundleGrant.id);
      const [settings, person, bundle] = await Promise.all([
        getSettings(trx),
        trx
          .selectFrom("person")
          .select(PERSON_COLUMNS)
          .where("id", "=", bundleGrant.person_id)
          .executeTakeFirstOrThrow(),
        trx
          .selectFrom("access_bundle")
          .select(["id", "name", "retired_at"])
          .where("id", "=", bundleGrant.bundle_id)
          .forShare()
          .executeTakeFirstOrThrow(),
      ]);

      const issues: ValidationIssue[] = [];
      if (bundleGrant.status !== "active") {
        issues.push({ path: "id", message: "Access package is not active" });
      } else if (bundleGrant.expires_at === null) {
        issues.push({ path: "id", message: "Access package has no expiry" });
      } else if (!inExtensionWindow(bundleGrant, now, settings.extensionWindowDays)) {
        issues.push({
          path: "id",
          message:
            bundleGrant.expires_at.getTime() <= now.getTime()
              ? "Access package has expired"
              : "Extension window is not open yet",
        });
      }
      if (bundle.retired_at !== null) {
        issues.push({ path: "id", message: "Access package is retired" });
      }
      if (components.length === 0) {
        issues.push({ path: "id", message: "Access package holds no access" });
      }
      const term = resolveRequestedUntil(
        body,
        bundleTerm(components.map((component) => toTerm(component, settings))),
        now,
        "",
      );
      if ("issue" in term) {
        issues.push(term.issue);
      }
      const justification = body.justification?.trim() ?? "";
      const privileged = components.some((component) => component.approval_class === "privileged");
      if (justification === "" && (settings.justification === "always" || privileged)) {
        issues.push({ path: "justification", message: "Justification is required" });
      }
      if ("issue" in term || issues.length > 0) {
        throw new AppError("validation", "Request validation failed", { issues });
      }
      await assertExtensionIamSubject(trx, {
        personId: bundleGrant.person_id,
        systemIds: components.map((component) => component.system_id),
        systems: options.config?.systems,
        identitySystemCode: options.identitySystemCode,
      });
      for (const component of components) {
        await assertNoOpenGrantChange(trx, component.id);
      }

      const request = await trx
        .insertInto("request")
        .values({
          kind: "access",
          author_id: String(user.personId),
          beneficiary_id: String(user.personId),
          bundle_id: bundleGrant.bundle_id,
          justification,
          created_at: now,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      const items = await trx
        .insertInto("request_item")
        .values(
          components.map((component) => ({
            request_id: request.id,
            entitlement_id: component.entitlement_id,
            kind: "extension" as const,
            grant_id: component.id,
            level: component.level,
            requested_until: term.until,
          })),
        )
        .returningAll()
        .execute();

      const componentByGrant = new Map(components.map((component) => [component.id, component]));
      const notifiable = items.map((item) => {
        const component = item.grant_id === null ? undefined : componentByGrant.get(item.grant_id);
        return {
          id: item.id,
          grantId: item.grant_id,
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
          beneficiaryId: Number(person.id),
          personName: person.full_name,
          bundleId: Number(bundle.id),
          bundleName: bundle.name,
          bundleGrantId: Number(bundleGrant.id),
          items: notifiable.map((item) => ({
            itemId: Number(item.id),
            kind: "extension",
            entitlementName: item.entitlementName,
            grantId: Number(item.grantId),
            requestedUntil: item.requestedUntil?.toISOString() ?? null,
          })),
        },
      });
      await notifyAwaitingApproval(
        trx,
        options.notify,
        { id: request.id, requesterName: person.full_name },
        notifiable,
        clock,
      );

      return {
        result: await buildRequestDetail(trx, request, callerOf(user)),
        audit: receipt,
      };
    },
  );
}

// The last approval of a package extension: the package grant and every source it still holds get
// the new term, and each of its grants is recomputed from its sources.
export async function extendBundleGrantTerm(
  trx: Transaction<DB>,
  bundleGrant: BundleGrantRow,
  items: readonly Selectable<RequestItem>[],
  ctx: SourcesContext,
): Promise<void> {
  const [first] = items;
  if (!first) {
    throw new AppError("internal", "Access package extension has no items");
  }
  const until = first.requested_until;
  const grants = await lockLiveComponents(trx, bundleGrant.id);
  await trx
    .updateTable("bundle_grant")
    .set({ expires_at: until })
    .where("id", "=", bundleGrant.id)
    .execute();
  await trx
    .updateTable("access_grant_source")
    .set({ expires_at: until })
    .where("bundle_grant_id", "=", bundleGrant.id)
    .where("released_at", "is", null)
    .execute();
  for (const grant of grants) {
    await recomputeGrant(trx, grant.id, ctx);
  }
  await trx
    .updateTable("request_item")
    .set({ status: "provisioned" })
    .where(
      "id",
      "in",
      items.map((item) => item.id),
    )
    .execute();

  const [bundle, person] = await Promise.all([
    trx
      .selectFrom("access_bundle")
      .select(["id", "code", "name"])
      .where("id", "=", bundleGrant.bundle_id)
      .executeTakeFirstOrThrow(),
    trx
      .selectFrom("person")
      .select(["id", "login", "full_name"])
      .where("id", "=", bundleGrant.person_id)
      .executeTakeFirstOrThrow(),
  ]);
  await ctx.record({
    action: AUDIT_ACTION.BUNDLE_GRANT_EXTENDED,
    objectType: AUDIT_OBJECT_TYPE.BUNDLE_GRANT,
    objectId: Number(bundleGrant.id),
    details: {
      bundleId: Number(bundle.id),
      bundleCode: bundle.code,
      bundleName: bundle.name,
      personId: Number(person.id),
      personLogin: person.login,
      personName: person.full_name,
      requestId: Number(first.request_id),
      previousExpiresAt: bundleGrant.expires_at?.toISOString() ?? null,
      expiresAt: until?.toISOString() ?? null,
      components: grants.map((grant) => ({
        grantId: Number(grant.id),
        entitlementId: Number(grant.entitlement_id),
      })),
    },
  });
}
