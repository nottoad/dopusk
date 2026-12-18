import type { ReconcileMode } from "@dopusk/config";
import type { ExternalRef } from "@dopusk/connector-kit";
import type { DB, Json } from "@dopusk/db";
import type { Kysely } from "kysely";

function roleObject(ref: Json): string | undefined {
  if (ref === null || typeof ref !== "object" || Array.isArray(ref)) return undefined;
  return typeof ref.object === "string" && ref.object.trim() ? ref.object : undefined;
}

export async function passwordRecoveryTargets(
  db: Kysely<DB>,
  input: {
    accountId: string;
    systemId: string;
    ceiling: ReconcileMode;
    now: Date;
    lockGrants?: boolean;
  },
): Promise<ExternalRef[]> {
  if (input.ceiling !== "enforce") return [];
  const state = await db
    .selectFrom("yandex_mdb_password_state as state")
    .innerJoin("external_account as account", "account.id", "state.external_account_id")
    .select([
      "state.access_period",
      "state.role_oid",
      "state.deferred_entitlement_ids",
      "state.end_requested",
      "state.end_role",
      "state.write_kind",
      "state.write_outcome",
      "state.sessions_ended",
      "account.person_id",
    ])
    .where("account.id", "=", input.accountId)
    .where("account.system_id", "=", input.systemId)
    .executeTakeFirst();
  if (
    !state?.role_oid ||
    !state.person_id ||
    (Number(state.access_period) === 0 &&
      !(state.write_kind === "enable" && state.write_outcome === "pending"))
  )
    return [];
  if (state.write_kind === "end" && state.write_outcome === "succeeded" && state.sessions_ended)
    return [];
  let grantQuery = db
    .selectFrom("access_grant as grant")
    .innerJoin("entitlement as entitlement", "entitlement.id", "grant.entitlement_id")
    .select(["grant.status", "grant.valid_from", "grant.expires_at"])
    .where("grant.person_id", "=", state.person_id)
    .where("entitlement.system_id", "=", input.systemId)
    .where("grant.status", "in", ["pending", "active", "revoking"])
    .orderBy("grant.id");
  if (input.lockGrants !== false) {
    grantQuery = grantQuery.forUpdate();
  }
  const grants = await grantQuery.execute();
  if (
    grants.some(
      (grant) =>
        grant.status !== "active" ||
        (grant.valid_from <= input.now &&
          (grant.expires_at === null || grant.expires_at > input.now)),
    )
  )
    return [];
  if (state.end_requested && state.end_role) return [{ object: state.end_role }];
  const ids = state.deferred_entitlement_ids;
  if (ids.length === 0) return [];
  const targets = await db
    .selectFrom("entitlement")
    .select(["id", "external_ref", "retired_at", "reconcile_mode"])
    .where("system_id", "=", input.systemId)
    .where("id", "in", ids)
    .orderBy("id")
    .execute();
  if (
    targets.length !== ids.length ||
    targets.some((target) => target.retired_at || target.reconcile_mode !== "enforce")
  )
    return [];
  const objects = targets.map((target) => roleObject(target.external_ref));
  if (objects.some((object) => !object)) return [];
  return [...new Set(objects.filter((object): object is string => object !== undefined))].map(
    (object) => ({ object }),
  );
}
