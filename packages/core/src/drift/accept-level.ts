import type { AppConfig } from "@dopusk/config";
import type { DriftAcceptResponse } from "@dopusk/contract";
import type { DB, DriftEvent, Entitlement } from "@dopusk/db";
import { type Selectable, sql, type Transaction } from "kysely";
import {
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
  type AuditedTransactionContext,
  type AuditReceipt,
} from "../audit";
import { externalObject } from "../catalog/external-ref";
import { catalogAccessLevels } from "../catalog/levels";
import { findSystemConnection } from "../connector-schemas";
import { AppError } from "../errors";
import { assertDirectlyManaged, setDirectTerms } from "../grants/sources";
import { loadDriftItemById } from "./read";

export interface AcceptLevelMismatchInput {
  trx: Transaction<DB>;
  record: AuditedTransactionContext["audit"];
  config: AppConfig;
  adminPersonId: number;
  now: Date;
  drift: Selectable<DriftEvent>;
  level: { actual: string; expected: string };
  grant: { id: string; person_id: string; status: string; level: string | null };
  entitlement: Selectable<Entitlement>;
  person: { id: string; login: string; full_name: string; status: string };
}

// Aligns the active grant with the level the holder already has in the system. The caller holds the
// person, access_grant and drift_event locks; this function takes the external_account lock last.
export async function acceptLevelMismatch(
  input: AcceptLevelMismatchInput,
): Promise<{ result: DriftAcceptResponse; audit: AuditReceipt }> {
  const { trx, record, config, adminPersonId, now, drift, level, grant, entitlement, person } =
    input;

  if (person.status === "disabled") {
    throw new AppError("conflict", "Cannot accept drift for a disabled person", {
      reason: "person_disabled",
    });
  }
  if (grant.status !== "active") {
    throw new AppError("conflict", "Only drift for an active grant can be accepted", {
      reason: "grant_not_active",
    });
  }
  await assertDirectlyManaged(trx, grant.id);

  const system = await trx
    .selectFrom("target_system")
    .select(["code", "name", "connector_type"])
    .where("id", "=", entitlement.system_id)
    .executeTakeFirstOrThrow();
  const policy = catalogAccessLevels(
    system.connector_type,
    entitlement.external_ref,
    findSystemConnection(config.systems, system.code, system.connector_type),
  );
  const object = externalObject(entitlement.external_ref);
  if (policy === undefined || object === null) {
    throw new AppError("conflict", "Membership level is not allowed for this access", {
      reason: "level_not_allowed",
    });
  }

  const levelChanged = () =>
    new AppError("conflict", "The access level changed after this item was detected", {
      reason: "level_changed",
    });
  if ((grant.level ?? policy.defaultLevel) !== level.expected) {
    throw levelChanged();
  }

  const account = await trx
    .selectFrom("external_account")
    .select(["id", "external_id"])
    .where("system_id", "=", entitlement.system_id)
    .where("person_id", "=", grant.person_id)
    .forUpdate()
    .executeTakeFirst();
  const membership =
    account === undefined
      ? undefined
      : await trx
          .selectFrom("external_object")
          .select(sql<string | null>`attrs ->> 'level'`.as("level"))
          .where("system_id", "=", entitlement.system_id)
          .where("kind", "=", "membership")
          .where("parent_external_id", "=", object)
          .where("external_id", "=", account.external_id)
          .executeTakeFirst();
  if (account === undefined || membership?.level !== level.actual) {
    throw levelChanged();
  }
  if (!policy.levels.includes(level.actual)) {
    throw new AppError("conflict", "Membership level is not allowed for this access", {
      reason: "level_not_allowed",
    });
  }

  await setDirectTerms(trx, grant.id, { level: level.actual }, now);
  await trx
    .updateTable("drift_event")
    .set({
      resolved_at: now,
      resolution: "accepted",
      last_error: null,
      details: JSON.stringify({ level, actualLevel: level.actual }),
    })
    .where("id", "=", drift.id)
    .execute();

  const receipt = await record({
    action: AUDIT_ACTION.DRIFT_RESOLVED,
    objectType: AUDIT_OBJECT_TYPE.DRIFT_EVENT,
    objectId: Number(drift.id),
    details: {
      reason: "level_accepted",
      grantId: Number(grant.id),
      entitlementId: Number(entitlement.id),
      entitlementCode: entitlement.code,
      entitlementName: entitlement.name,
      systemCode: system.code,
      systemName: system.name,
      personId: Number(person.id),
      personLogin: person.login,
      personName: person.full_name,
      accountId: Number(account.id),
      previousLevel: level.expected,
      level: level.actual,
    },
  });

  const updatedItem = await loadDriftItemById(trx, drift.id, adminPersonId, config);
  if (!updatedItem) {
    throw new AppError("internal", "Accepted drift item could not be reloaded");
  }
  return {
    result: { drift: updatedItem, grantId: Number(grant.id) },
    audit: receipt,
  };
}
