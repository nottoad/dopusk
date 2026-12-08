import type {
  EntitlementOwnersResponse,
  OwnerPerson,
  SetOwnersBody,
  SystemOwnersResponse,
} from "@dopusk/contract";
import type { DB, DopuskDatabase } from "@dopusk/db";
import type { Transaction } from "kysely";
import type { Actor } from "../actor";
import { AUDIT_ACTION, AUDIT_OBJECT_TYPE, type AuditLogger, auditedTransaction } from "../audit";
import { requireAdmin } from "../auth";
import type { Clock } from "../clock";
import { AppError, type ValidationIssue } from "../errors";
import type { CatalogDb } from "./service";

export interface OwnerMutationOptions {
  clock?: Clock;
  correlationId?: string;
  logger?: AuditLogger;
  secretValues?: readonly string[];
}

interface OwnerRow {
  id: string;
  login: string;
  full_name: string;
}

interface OwnerKey {
  id: string;
  system_id: string;
}

function ownerSnapshot(rows: readonly OwnerRow[]) {
  return { owners: rows.map((row) => ({ id: Number(row.id), login: row.login })) };
}

async function systemOwnersOf(
  db: CatalogDb,
  systemIds: readonly string[],
): Promise<Map<string, OwnerRow[]>> {
  const rows =
    systemIds.length === 0
      ? []
      : await db
          .selectFrom("system_owner")
          .innerJoin("person", "person.id", "system_owner.person_id")
          .select(["system_owner.system_id", "person.id", "person.login", "person.full_name"])
          .where("system_owner.system_id", "in", [...systemIds])
          .orderBy("person.login", "asc")
          .execute();
  const bySystem = new Map<string, OwnerRow[]>();
  for (const row of rows) {
    const list = bySystem.get(row.system_id) ?? [];
    list.push({ id: row.id, login: row.login, full_name: row.full_name });
    bySystem.set(row.system_id, list);
  }
  return bySystem;
}

async function ownOwnersOf(
  db: CatalogDb,
  entitlementIds: readonly string[],
): Promise<Map<string, OwnerRow[]>> {
  const rows =
    entitlementIds.length === 0
      ? []
      : await db
          .selectFrom("entitlement_owner")
          .innerJoin("person", "person.id", "entitlement_owner.person_id")
          .select([
            "entitlement_owner.entitlement_id",
            "person.id",
            "person.login",
            "person.full_name",
          ])
          .where("entitlement_owner.entitlement_id", "in", [...entitlementIds])
          .orderBy("person.login", "asc")
          .execute();
  const byEntitlement = new Map<string, OwnerRow[]>();
  for (const row of rows) {
    const list = byEntitlement.get(row.entitlement_id) ?? [];
    list.push({ id: row.id, login: row.login, full_name: row.full_name });
    byEntitlement.set(row.entitlement_id, list);
  }
  return byEntitlement;
}

// System owners come first; a person owning at both levels stays marked
// inherited: true and carries direct: true so callers keep both roles.
export async function ownersByEntitlement(
  db: CatalogDb,
  entitlements: readonly OwnerKey[],
): Promise<Map<string, OwnerPerson[]>> {
  const [inherited, own] = await Promise.all([
    systemOwnersOf(db, [...new Set(entitlements.map((entry) => entry.system_id))]),
    ownOwnersOf(
      db,
      entitlements.map((entry) => entry.id),
    ),
  ]);
  const result = new Map<string, OwnerPerson[]>();
  for (const entry of entitlements) {
    const ownRows = own.get(entry.id) ?? [];
    const ownIds = new Set(ownRows.map((row) => row.id));
    const seen = new Set<string>();
    const owners: OwnerPerson[] = [];
    for (const row of inherited.get(entry.system_id) ?? []) {
      seen.add(row.id);
      owners.push({
        id: Number(row.id),
        login: row.login,
        fullName: row.full_name,
        inherited: true,
        ...(ownIds.has(row.id) ? { direct: true } : {}),
      });
    }
    for (const row of ownRows) {
      if (!seen.has(row.id)) {
        owners.push({
          id: Number(row.id),
          login: row.login,
          fullName: row.full_name,
          inherited: false,
        });
      }
    }
    result.set(entry.id, owners);
  }
  return result;
}

export async function isResourceOwner(db: CatalogDb, personId: number): Promise<boolean> {
  const person = String(personId);
  const [own, inherited] = await Promise.all([
    db
      .selectFrom("entitlement_owner")
      .select("person_id")
      .where("person_id", "=", person)
      .limit(1)
      .executeTakeFirst(),
    db
      .selectFrom("system_owner")
      .select("person_id")
      .where("person_id", "=", person)
      .limit(1)
      .executeTakeFirst(),
  ]);
  return own !== undefined || inherited !== undefined;
}

async function assertActivePersons(
  trx: Transaction<DB>,
  personIds: readonly string[],
): Promise<void> {
  if (personIds.length === 0) {
    return;
  }
  const rows = await trx
    .selectFrom("person")
    .select(["id", "login", "status"])
    .where("id", "in", [...personIds])
    .execute();
  const byId = new Map(rows.map((row) => [row.id, row]));
  const issues: ValidationIssue[] = [];
  for (const personId of personIds) {
    const row = byId.get(personId);
    if (!row) {
      issues.push({ path: "personIds", message: `Person ${personId} not found` });
    } else if (row.status !== "active") {
      issues.push({ path: "personIds", message: `Person ${row.login} is not active` });
    }
  }
  if (issues.length > 0) {
    throw new AppError("validation", "Owners must be active people", { issues });
  }
}

export async function setEntitlementOwners(
  db: DopuskDatabase,
  actor: Actor | null,
  id: number,
  body: SetOwnersBody,
  options: OwnerMutationOptions = {},
): Promise<EntitlementOwnersResponse> {
  const admin = requireAdmin(actor);
  return auditedTransaction(db, { actor: admin, ...options }, async ({ trx, audit: record }) => {
    const entitlement = await trx
      .selectFrom("entitlement")
      .select(["id", "system_id", "code", "name"])
      .where("id", "=", String(id))
      .forUpdate()
      .executeTakeFirst();
    if (!entitlement) {
      throw new AppError("not_found", "Entitlement not found");
    }
    const personIds = [...new Set(body.personIds.map(String))];
    await assertActivePersons(trx, personIds);

    const before = (await ownOwnersOf(trx, [entitlement.id])).get(entitlement.id) ?? [];
    const current = new Set(before.map((row) => row.id));
    const removed = [...current].filter((personId) => !personIds.includes(personId));
    const added = personIds.filter((personId) => !current.has(personId));
    if (removed.length > 0) {
      await trx
        .deleteFrom("entitlement_owner")
        .where("entitlement_id", "=", entitlement.id)
        .where("person_id", "in", removed)
        .execute();
    }
    if (added.length > 0) {
      await trx
        .insertInto("entitlement_owner")
        .values(added.map((personId) => ({ entitlement_id: entitlement.id, person_id: personId })))
        .onConflict((oc) => oc.doNothing())
        .execute();
    }

    const after = (await ownOwnersOf(trx, [entitlement.id])).get(entitlement.id) ?? [];
    const owners = (await ownersByEntitlement(trx, [entitlement])).get(entitlement.id) ?? [];
    const receipt = await record({
      action: AUDIT_ACTION.CATALOG_CHANGED,
      objectType: AUDIT_OBJECT_TYPE.ENTITLEMENT,
      objectId: Number(entitlement.id),
      details: {
        code: entitlement.code,
        name: entitlement.name,
        before: ownerSnapshot(before),
        after: ownerSnapshot(after),
      },
    });
    return { result: { entitlementId: Number(entitlement.id), owners }, audit: receipt };
  });
}

export async function setSystemOwners(
  db: DopuskDatabase,
  actor: Actor | null,
  code: string,
  body: SetOwnersBody,
  options: OwnerMutationOptions = {},
): Promise<SystemOwnersResponse> {
  const admin = requireAdmin(actor);
  return auditedTransaction(db, { actor: admin, ...options }, async ({ trx, audit: record }) => {
    const system = await trx
      .selectFrom("target_system")
      .select(["id", "name"])
      .where("code", "=", code)
      .forUpdate()
      .executeTakeFirst();
    if (!system) {
      throw new AppError("not_found", "System not found");
    }
    const personIds = [...new Set(body.personIds.map(String))];
    await assertActivePersons(trx, personIds);

    const before = (await systemOwnersOf(trx, [system.id])).get(system.id) ?? [];
    const current = new Set(before.map((row) => row.id));
    const removed = [...current].filter((personId) => !personIds.includes(personId));
    const added = personIds.filter((personId) => !current.has(personId));
    if (removed.length > 0) {
      await trx
        .deleteFrom("system_owner")
        .where("system_id", "=", system.id)
        .where("person_id", "in", removed)
        .execute();
    }
    if (added.length > 0) {
      await trx
        .insertInto("system_owner")
        .values(added.map((personId) => ({ system_id: system.id, person_id: personId })))
        .onConflict((oc) => oc.doNothing())
        .execute();
    }

    const after = (await systemOwnersOf(trx, [system.id])).get(system.id) ?? [];
    const receipt = await record({
      action: AUDIT_ACTION.CATALOG_CHANGED,
      objectType: AUDIT_OBJECT_TYPE.TARGET_SYSTEM,
      objectId: Number(system.id),
      details: {
        systemCode: code,
        systemName: system.name,
        before: ownerSnapshot(before),
        after: ownerSnapshot(after),
      },
    });
    return {
      result: {
        systemCode: code,
        owners: after.map((row) => ({
          id: Number(row.id),
          login: row.login,
          fullName: row.full_name,
        })),
      },
      audit: receipt,
    };
  });
}
