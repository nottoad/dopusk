import {
  type AppConfig,
  getEffectiveSystemCeiling,
  type ReconcileMode,
  redactSecrets,
} from "@dopusk/config";
import { KEYCLOAK_CONNECTOR_TYPE } from "@dopusk/connector-keycloak/schema";
import type { ConnectorSchema, ExternalRef } from "@dopusk/connector-kit";
import { VPN_CONNECTOR_TYPE } from "@dopusk/connector-vpn/schema";
import type { DB, DopuskDatabase, Json } from "@dopusk/db";
import { type SelectQueryBuilder, sql, type Transaction } from "kysely";
import type { Actor } from "../actor";
import { AUDIT_ACTION, AUDIT_OBJECT_TYPE, audit, flushTransactionAuditLogs } from "../audit";
import type { Clock } from "../clock";
import { AppError } from "../errors";
import { unlinkExternalAccount } from "../external-accounts/set-person";
import { type OutboxService, outboxIdempotencyKey, type WorkerLogger } from "../outbox";
import {
  type AccountOutboxOperation,
  type AccountStateDetails,
  type AccountStateObservation,
  type ActiveAdminProtection,
  loadActiveAdminProtection,
  loadInFlightAccountPersonIds,
  matchesAccountIdentifierSet,
  normalizeAccountIdentifiers,
  observeAccountStateDrift,
} from "./account-state";
import {
  type DirectRoleCompositeSource,
  type DirectRoleDriftDetails,
  type DirectRoleObservation,
  loadCatalogRoleCarriers,
  observeDirectRoleDrift,
  resolveDirectRoleEffectiveMode,
} from "./direct-roles";
import { groupEnforceBlock } from "./group-membership";
import { normalizeReconcileMode, resolveEffectiveReconcileMode } from "./mode";
import { type ObjectDriftDetails, type ObjectObservations, observeObjectDrift } from "./object";
import { passwordRecoveryTargets } from "./password-recovery";

export interface ReconcileNotifierEvent {
  event: "drift.detected";
  dedupeKey: string;
  payload: {
    systemName: string;
    detectedAt: string;
    extraCount: number;
    missingCount: number;
    objectCount: number;
    accountCount: number;
  };
}

type ReconcileNotifier = (trx: Transaction<DB>, event: ReconcileNotifierEvent) => Promise<unknown>;

export interface ReconcileDriftDetails extends ObjectDriftDetails, Partial<DirectRoleDriftDetails> {
  readonly level?: { readonly actual: string; readonly expected: string };
  readonly account_missing?: true;
  readonly actualLevel?: string;
  readonly accountState?: AccountStateDetails;
}

export interface ReconcileRunOptions {
  readonly clock: Clock;
  readonly ceiling: ReconcileMode;
  readonly identitySystem?: string;
  readonly reconcileRestoreDeletedAccounts?: boolean;
  readonly accountDirectory?: ConnectorSchema["accountDirectory"];
  readonly schema?: ConnectorSchema;
  readonly snapshotAt?: Date;
  readonly protectedAccounts?: readonly string[];
  readonly membershipProtectedAccounts?: readonly string[];
  // Matched by login and external id only, like connection.import.excludeAccounts in the import.
  readonly excludedAccounts?: readonly string[];
  readonly directRoles?: {
    readonly mode?: "remove" | "ignore";
    readonly keep?: readonly string[];
  };
  readonly outbox?: OutboxService;
  readonly notify?: ReconcileNotifier;
  readonly secretValues?: readonly string[];
  readonly logger?: WorkerLogger;
}

export type ReconcileRunResult =
  | { readonly status: "skipped"; readonly reason: "ceiling_off" }
  | { readonly status: "failed"; readonly error: string }
  | {
      readonly status: "done";
      readonly runId: string;
      readonly entitlementsChecked: number;
      readonly extraFound: number;
      readonly missingFound: number;
      readonly objectFound: number;
      readonly accountFound: number;
      readonly directRoleFound: number;
      readonly newExtraFound: number;
      readonly newMissingFound: number;
      readonly newObjectFound: number;
      readonly newAccountFound: number;
      readonly newDirectRoleFound: number;
      readonly enforced: number;
    };

type Trx = Transaction<DB>;

interface ReconcileCounts {
  entitlementsChecked: number;
  extraFound: number;
  missingFound: number;
  objectFound: number;
  accountFound: number;
  directRoleFound: number;
  newExtraFound: number;
  newNotifiableExtraFound: number;
  newMissingFound: number;
  newObjectFound: number;
  newAccountFound: number;
  newDirectRoleFound: number;
}

interface ReconcileTarget {
  readonly id: string;
  readonly revision: number;
  readonly reconcileMode: ReconcileMode;
  readonly leadManaged: boolean;
  readonly object: string | null;
  readonly objectRef?: ExternalRef;
  readonly expectedLevel?: string;
  readonly levels?: readonly string[];
}

interface ExtraObservation {
  readonly entitlementId: string;
  readonly accountId: string;
  readonly actualLevel?: string;
  readonly notify: boolean;
  readonly unmanaged: boolean;
}

interface MissingObservation {
  readonly entitlementId: string;
  readonly details: ReconcileDriftDetails;
}

function isPlainRecord(value: Json | undefined): value is { [key: string]: Json | undefined } {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseViaComposite(raw: Json | undefined): DirectRoleCompositeSource[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const entries: DirectRoleCompositeSource[] = [];
  for (const item of raw) {
    if (
      isPlainRecord(item) &&
      typeof item.directRole === "string" &&
      Array.isArray(item.catalogRoles)
    ) {
      entries.push({
        directRole: item.directRole,
        catalogRoles: item.catalogRoles.filter((role): role is string => typeof role === "string"),
      });
    }
  }
  return entries.length > 0 ? entries : undefined;
}

export function parseDriftDetails(raw: Json): ReconcileDriftDetails {
  if (!isPlainRecord(raw)) {
    return {};
  }
  const { level, roles, accountState, directRoles, catalogRoles, viaComposite } = raw;
  const parsedViaComposite = parseViaComposite(viaComposite);
  return {
    ...(isPlainRecord(level) &&
    typeof level.actual === "string" &&
    typeof level.expected === "string"
      ? { level: { actual: level.actual, expected: level.expected } }
      : {}),
    ...(typeof raw.actualLevel === "string" ? { actualLevel: raw.actualLevel } : {}),
    ...(raw.account_missing === true ? { account_missing: true as const } : {}),
    ...(raw.group_missing === true ? { group_missing: true as const } : {}),
    ...(isPlainRecord(roles) && Array.isArray(roles.missing) && Array.isArray(roles.extra)
      ? {
          roles: {
            missing: roles.missing.filter((role): role is string => typeof role === "string"),
            extra: roles.extra.filter((role): role is string => typeof role === "string"),
          },
        }
      : {}),
    ...(isPlainRecord(accountState) &&
    typeof accountState.actualEnabled === "boolean" &&
    typeof accountState.expectedEnabled === "boolean"
      ? {
          accountState: {
            actualEnabled: accountState.actualEnabled,
            expectedEnabled: accountState.expectedEnabled,
          },
        }
      : {}),
    ...(Array.isArray(directRoles)
      ? { directRoles: directRoles.filter((role): role is string => typeof role === "string") }
      : {}),
    ...(Array.isArray(catalogRoles)
      ? { catalogRoles: catalogRoles.filter((role): role is string => typeof role === "string") }
      : {}),
    ...(parsedViaComposite !== undefined ? { viaComposite: parsedViaComposite } : {}),
  };
}

function driftDetailsKey(details: ReconcileDriftDetails): string {
  if (details.group_missing === true) {
    return "group_missing";
  }
  if (details.account_missing === true) {
    return "account_missing";
  }
  if (details.level !== undefined) {
    return `level:${details.level.actual}:${details.level.expected}`;
  }
  if (details.roles !== undefined) {
    return JSON.stringify([details.roles.missing, details.roles.extra]);
  }
  if (details.accountState !== undefined) {
    return `account:${details.accountState.actualEnabled}:${details.accountState.expectedEnabled}`;
  }
  if (details.directRoles !== undefined || details.catalogRoles !== undefined) {
    return JSON.stringify([
      details.directRoles ?? [],
      details.catalogRoles ?? [],
      details.viaComposite ?? [],
    ]);
  }
  return "none";
}

function parseTarget(
  row: {
    id: string;
    revision: number;
    reconcile_mode: string;
    managed_by: string;
    external_ref: Json;
    retired_at: Date | null;
  },
  options: Pick<ReconcileRunOptions, "schema" | "snapshotAt">,
): ReconcileTarget {
  const target = {
    id: row.id,
    revision: row.revision,
    reconcileMode: normalizeReconcileMode(row.reconcile_mode),
    leadManaged: row.managed_by === "leads",
  };
  const ref = row.external_ref;
  if (!isPlainRecord(ref) || typeof ref.object !== "string" || ref.object.trim() === "") {
    return { ...target, object: null };
  }
  const parsed =
    row.retired_at === null && options.snapshotAt
      ? options.schema?.externalRef.safeParse(ref)
      : undefined;
  return {
    ...target,
    object: ref.object,
    objectRef: parsed?.data,
    ...(typeof ref.level === "string" ? { expectedLevel: ref.level } : {}),
    levels: target.leadManaged ? (options.schema?.levels?.(ref.object) ?? undefined) : undefined,
  };
}

function stringAttribute(attrs: Json, name: string): string | undefined {
  return isPlainRecord(attrs) && typeof attrs[name] === "string" ? attrs[name] : undefined;
}

// `undefined` means the grant matches the snapshot.
function missingDetails(
  groupMissing: boolean,
  accountMissing: boolean,
  membershipAttrs: Json | undefined,
  expectedLevel: string | undefined,
  target: ReconcileTarget,
): ReconcileDriftDetails | undefined {
  if (groupMissing) {
    return { group_missing: true };
  }
  if (accountMissing) {
    return { account_missing: true };
  }
  if (membershipAttrs === undefined) {
    return {};
  }
  const actual = stringAttribute(membershipAttrs, "level");
  if (expectedLevel === undefined || actual === undefined || actual === expectedLevel) {
    return undefined;
  }
  if (target.leadManaged) {
    const actualRank = target.levels?.indexOf(actual) ?? -1;
    const expectedRank = target.levels?.indexOf(expectedLevel) ?? -1;
    if (actualRank < 0 || expectedRank < 0 || actualRank >= expectedRank) {
      return undefined;
    }
  }
  return { level: { actual, expected: expectedLevel } };
}

function pairKey(personId: string, entitlementId: string): string {
  return `${personId}:${entitlementId}`;
}

function extraKey(entitlementId: string, accountId: string): string {
  return `${entitlementId}:${accountId}`;
}

async function loadAncestorLevels(
  trx: Trx,
  systemId: string,
  objects: readonly string[],
  now: Date,
): Promise<Map<string, string>> {
  if (objects.length === 0) return new Map();
  const object = sql<string>`${sql.ref("entitlement.external_ref")} ->> 'object'`;
  const rows = await trx
    .selectFrom("access_grant")
    .innerJoin("entitlement", "entitlement.id", "access_grant.entitlement_id")
    .select([
      "access_grant.person_id",
      object.as("object"),
      sql<
        string | null
      >`coalesce(${sql.ref("access_grant.level")}, ${sql.ref("entitlement.external_ref")} ->> 'level')`.as(
        "level",
      ),
    ])
    .where("entitlement.system_id", "=", systemId)
    .where(object, "in", objects)
    .where("access_grant.status", "=", "active")
    .where("access_grant.valid_from", "<=", now)
    .where((eb) => eb.or([eb("expires_at", "is", null), eb("expires_at", ">", now)]))
    .execute();
  return new Map(
    rows.flatMap((row) =>
      row.level === null ? [] : [[pairKey(row.person_id, row.object), row.level]],
    ),
  );
}

async function observeDrift(
  trx: Trx,
  systemId: string,
  targets: readonly ReconcileTarget[],
  protectedSet: ReadonlySet<string>,
  options: ReconcileRunOptions,
  now: Date,
): Promise<{
  extra: Map<string, ExtraObservation>;
  missing: Map<string, MissingObservation>;
  objects: ObjectObservations;
  groups: ReadonlyMap<string, Json>;
}> {
  const objectTargets = new Map<string, ExternalRef>();
  const groupIds = new Set<string>();
  for (const target of targets) {
    if (target.object !== null) {
      groupIds.add(target.object);
    }
    if (target.objectRef !== undefined) {
      objectTargets.set(target.id, target.objectRef);
      groupIds.add(target.objectRef.object);
    }
  }
  const objects = [...groupIds];
  const entitlementIds = targets.map((target) => target.id);
  const ancestorsByObject = new Map(
    objects.map((object) => [object, options.schema?.ancestors?.(object) ?? []]),
  );
  const ancestors = [...new Set([...ancestorsByObject.values()].flat())];

  const [snapshotAccountRows, accountRows, grantRows, ancestorLevels] = await Promise.all([
    trx
      .selectFrom("external_object")
      .select(["external_id", "attrs"])
      .where("system_id", "=", systemId)
      .where("kind", "=", "account")
      .execute(),
    trx
      .selectFrom("external_account")
      .select(["id", "external_id", "login", "person_id"])
      .where("system_id", "=", systemId)
      .execute(),
    trx
      .selectFrom("access_grant")
      .select((eb) => [
        "id",
        "person_id",
        "entitlement_id",
        "status",
        "level",
        eb
          .exists(
            eb
              .selectFrom("request_item")
              .select("id")
              .whereRef("request_item.grant_id", "=", "access_grant.id")
              .where("request_item.kind", "=", "level")
              .where("request_item.status", "=", "approved"),
          )
          .as("changing_level"),
      ])
      .where("entitlement_id", "in", entitlementIds)
      .where("status", "in", ["pending", "active", "revoking"])
      .execute(),
    loadAncestorLevels(trx, systemId, ancestors, now),
  ]);
  const groupRows =
    objects.length > 0
      ? await trx
          .selectFrom("external_object")
          .select(["external_id", "attrs"])
          .where("system_id", "=", systemId)
          .where("kind", "=", "group")
          .where("external_id", "in", objects)
          .execute()
      : [];
  const membershipRows =
    objects.length > 0
      ? await trx
          .selectFrom("external_object")
          .select(["parent_external_id", "external_id", "name", "attrs"])
          .where("system_id", "=", systemId)
          .where("kind", "=", "membership")
          .where("parent_external_id", "in", objects)
          .execute()
      : [];

  const groups = new Map(groupRows.map((row) => [row.external_id, row.attrs]));
  const snapshotAccounts = new Set(snapshotAccountRows.map((row) => row.external_id));
  const snapshotEmails = new Map(
    snapshotAccountRows.map((row) => [row.external_id, stringAttribute(row.attrs, "email")]),
  );
  const excludedSet = normalizeAccountIdentifiers(options.excludedAccounts ?? []);
  const isSkipped = (account: { external_id: string; login: string | null }): boolean =>
    matchesAccountIdentifierSet(account, snapshotEmails.get(account.external_id), protectedSet) ||
    matchesAccountIdentifierSet(account, undefined, excludedSet);
  const accountByExternalId = new Map(accountRows.map((row) => [row.external_id, row]));
  const accountByPersonId = new Map<string, (typeof accountRows)[number]>();
  for (const account of accountRows) {
    if (account.person_id !== null) {
      accountByPersonId.set(account.person_id, account);
    }
  }

  // object → member external id → membership attrs
  const membersByObject = new Map<string, Map<string, { attrs: Json; name: string | null }>>();
  for (const row of membershipRows) {
    const members =
      membersByObject.get(row.parent_external_id) ??
      new Map<string, { attrs: Json; name: string | null }>();
    members.set(row.external_id, { attrs: row.attrs, name: row.name });
    membersByObject.set(row.parent_external_id, members);
  }

  const inFlightPairs = new Set<string>();
  const activePairs = new Set<string>();
  const activeGrantsByEntitlement = new Map<string, typeof grantRows>();
  for (const grant of grantRows) {
    const key = pairKey(grant.person_id, grant.entitlement_id);
    if (grant.status !== "active" || grant.changing_level) {
      inFlightPairs.add(key);
      continue;
    }
    activePairs.add(key);
    const grants = activeGrantsByEntitlement.get(grant.entitlement_id) ?? [];
    grants.push(grant);
    activeGrantsByEntitlement.set(grant.entitlement_id, grants);
  }

  const extra = new Map<string, ExtraObservation>();
  const missing = new Map<string, MissingObservation>();

  for (const target of targets) {
    const members = target.object === null ? undefined : membersByObject.get(target.object);
    const groupMissing = target.object === null || !groups.has(target.object);
    const ancestors = target.object === null ? [] : (ancestorsByObject.get(target.object) ?? []);
    const ladder = target.object === null ? undefined : options.schema?.levels?.(target.object);

    if (members) {
      for (const [externalId, member] of members) {
        const { attrs } = member;
        const unmanaged =
          options.schema?.type === VPN_CONNECTOR_TYPE &&
          isPlainRecord(attrs) &&
          attrs.unmanaged === true &&
          externalId.startsWith("unmanaged ");
        let account = accountByExternalId.get(externalId);
        if (isSkipped(account ?? { external_id: externalId, login: member.name })) {
          continue;
        }
        if (!account && unmanaged) {
          await trx
            .insertInto("external_account")
            .values({
              system_id: systemId,
              external_id: externalId,
              login: member.name,
            })
            .onConflict((conflict) => conflict.columns(["system_id", "external_id"]).doNothing())
            .execute();
          account = await trx
            .selectFrom("external_account")
            .select(["id", "external_id", "login", "person_id"])
            .where("system_id", "=", systemId)
            .where("external_id", "=", externalId)
            .executeTakeFirstOrThrow();
          accountByExternalId.set(externalId, account);
        }
        if (!account) continue;
        const actualLevel = stringAttribute(attrs, "level");
        const personId = account.person_id;
        if (personId !== null) {
          const pair = pairKey(personId, target.id);
          if (inFlightPairs.has(pair) || activePairs.has(pair)) {
            continue;
          }
          const actualRank = ladder?.indexOf(actualLevel ?? "") ?? -1;
          if (
            actualRank >= 0 &&
            ancestors.some((ancestor) => {
              const parentLevel = ancestorLevels.get(pairKey(personId, ancestor));
              return (
                parentLevel !== undefined && (ladder?.indexOf(parentLevel) ?? -1) >= actualRank
              );
            })
          ) {
            continue;
          }
        }
        extra.set(extraKey(target.id, account.id), {
          entitlementId: target.id,
          accountId: account.id,
          actualLevel,
          notify: !target.leadManaged,
          unmanaged,
        });
      }
    }

    for (const grant of activeGrantsByEntitlement.get(target.id) ?? []) {
      const account = accountByPersonId.get(grant.person_id);
      if (account && isSkipped(account)) {
        continue;
      }
      const details = missingDetails(
        groupMissing,
        options.accountDirectory !== "derived" &&
          (account === undefined || !snapshotAccounts.has(account.external_id)),
        account === undefined ? undefined : members?.get(account.external_id)?.attrs,
        grant.level ?? target.expectedLevel,
        target,
      );
      if (details === undefined) {
        continue;
      }
      missing.set(grant.id, { entitlementId: target.id, details });
    }
  }

  const objectDrift: ObjectObservations =
    options.schema && options.snapshotAt && objectTargets.size > 0
      ? await observeObjectDrift(trx, {
          systemId,
          snapshotAt: options.snapshotAt,
          schema: options.schema,
          targets: objectTargets,
          groups,
        })
      : new Map();
  return { extra, missing, objects: objectDrift, groups };
}

async function applyObservations(
  trx: Trx,
  input: {
    runId: string;
    systemId: string;
    system: { readonly code: string; readonly name: string };
    entitlementIds: readonly string[];
    now: Date;
    clock: Clock;
    secretValues: readonly string[];
    extra: ReadonlyMap<string, ExtraObservation>;
    missing: ReadonlyMap<string, MissingObservation>;
    objects: ObjectObservations;
    accounts: ReadonlyMap<string, AccountStateObservation>;
    directRoles: ReadonlyMap<string, DirectRoleObservation>;
    inFlightAccountIds: ReadonlySet<string>;
  },
): Promise<ReconcileCounts> {
  const [openDrifts, openAccountDrifts, openDirectRoleDrifts] = await Promise.all([
    input.entitlementIds.length > 0
      ? trx
          .selectFrom("drift_event")
          .select([
            "id",
            "kind",
            "entitlement_id",
            "external_account_id",
            "grant_id",
            "details",
            "last_error",
          ])
          .where("resolved_at", "is", null)
          .where("entitlement_id", "in", [...input.entitlementIds])
          .execute()
      : Promise.resolve([]),
    trx
      .selectFrom("drift_event")
      .innerJoin("external_account", "external_account.id", "drift_event.external_account_id")
      .select([
        "drift_event.id",
        "drift_event.external_account_id",
        "drift_event.details",
        "drift_event.last_error",
      ])
      .where("drift_event.resolved_at", "is", null)
      .where("drift_event.kind", "=", "account")
      .where("external_account.system_id", "=", input.systemId)
      .execute(),
    trx
      .selectFrom("drift_event")
      .innerJoin("external_account", "external_account.id", "drift_event.external_account_id")
      .select([
        "drift_event.id",
        "drift_event.external_account_id",
        "drift_event.details",
        "drift_event.last_error",
        "external_account.external_id",
        "external_account.person_id",
      ])
      .where("drift_event.resolved_at", "is", null)
      .where("drift_event.kind", "=", "direct_role")
      .where("external_account.system_id", "=", input.systemId)
      .execute(),
  ]);

  const counts: ReconcileCounts = {
    entitlementsChecked: input.entitlementIds.length,
    extraFound: input.extra.size,
    missingFound: input.missing.size,
    objectFound: [...input.objects.values()].filter((observation) => observation !== null).length,
    accountFound: input.accounts.size,
    directRoleFound: input.directRoles.size,
    newExtraFound: 0,
    newNotifiableExtraFound: 0,
    newMissingFound: 0,
    newObjectFound: 0,
    newAccountFound: 0,
    newDirectRoleFound: 0,
  };

  const stillOpenExtra = new Set<string>();
  const stillOpenMissing = new Set<string>();
  const stillOpenObjects = new Set<string>();
  const stillOpenAccounts = new Set<string>();
  const stillOpenDirectRoles = new Set<string>();
  const inserted: {
    run_id: string;
    entitlement_id: string | null;
    kind: "extra" | "missing" | "object" | "account" | "direct_role";
    external_account_id: string | null;
    grant_id: string | null;
    detected_at: Date;
    details: string;
    last_error?: string | null;
  }[] = [];

  const closeDisappeared = async (id: string): Promise<void> => {
    await trx
      .updateTable("drift_event")
      .set({ resolved_at: input.now, resolution: "disappeared", last_error: null })
      .where("id", "=", id)
      .where("resolved_at", "is", null)
      .execute();
  };

  for (const drift of openDrifts) {
    if (drift.entitlement_id === null) {
      continue;
    }
    if (drift.kind === "extra") {
      const accountId = drift.external_account_id;
      const key = accountId === null ? undefined : extraKey(drift.entitlement_id, accountId);
      const observed = key === undefined ? undefined : input.extra.get(key);
      if (key !== undefined && observed !== undefined) {
        stillOpenExtra.add(key);
        if (
          parseDriftDetails(drift.details).actualLevel !== observed.actualLevel ||
          (observed.unmanaged && drift.last_error !== "unmanaged_access")
        ) {
          await trx
            .updateTable("drift_event")
            .set({
              details: JSON.stringify({ actualLevel: observed.actualLevel }),
              ...(observed.unmanaged ? { last_error: "unmanaged_access" } : {}),
            })
            .where("id", "=", drift.id)
            .where("resolved_at", "is", null)
            .execute();
        }
        continue;
      }
      await closeDisappeared(drift.id);
      continue;
    }

    if (drift.kind === "object") {
      const observed = input.objects.get(drift.entitlement_id);
      if (observed === undefined) {
        continue;
      }
      if (observed === null) {
        await closeDisappeared(drift.id);
        continue;
      }
      stillOpenObjects.add(drift.entitlement_id);
      const changed =
        driftDetailsKey(parseDriftDetails(drift.details)) !== driftDetailsKey(observed.details);
      const lastError = observed.lastError ?? (changed ? null : drift.last_error);
      if (changed || lastError !== drift.last_error) {
        await trx
          .updateTable("drift_event")
          .set({ details: JSON.stringify(observed.details), last_error: lastError })
          .where("id", "=", drift.id)
          .where("resolved_at", "is", null)
          .execute();
      }
      continue;
    }

    const grantId = drift.grant_id;
    const observed = grantId === null ? undefined : input.missing.get(grantId);
    if (grantId === null || observed === undefined) {
      await closeDisappeared(drift.id);
      continue;
    }
    stillOpenMissing.add(grantId);
    if (driftDetailsKey(parseDriftDetails(drift.details)) !== driftDetailsKey(observed.details)) {
      await trx
        .updateTable("drift_event")
        .set({ details: JSON.stringify(observed.details), last_error: null })
        .where("id", "=", drift.id)
        .execute();
    }
  }

  for (const drift of openAccountDrifts) {
    const accountId = drift.external_account_id;
    if (accountId === null) {
      await closeDisappeared(drift.id);
      continue;
    }
    if (input.inFlightAccountIds.has(accountId)) {
      continue;
    }
    const observed = input.accounts.get(accountId);
    if (!observed) {
      await closeDisappeared(drift.id);
      continue;
    }
    stillOpenAccounts.add(accountId);
    if (driftDetailsKey(parseDriftDetails(drift.details)) !== driftDetailsKey(observed.details)) {
      await trx
        .updateTable("drift_event")
        .set({ details: JSON.stringify(observed.details), last_error: null })
        .where("id", "=", drift.id)
        .where("resolved_at", "is", null)
        .execute();
    }
  }

  for (const drift of openDirectRoleDrifts) {
    const accountId = drift.external_account_id;
    const observed = accountId === null ? undefined : input.directRoles.get(accountId);
    if (accountId === null || !observed) {
      await closeDisappeared(drift.id);
      await audit(
        trx,
        SYSTEM_ACTOR,
        {
          action: AUDIT_ACTION.DRIFT_RESOLVED,
          objectType: AUDIT_OBJECT_TYPE.DRIFT_EVENT,
          objectId: Number(drift.id),
          details: {
            reason: "disappeared",
            kind: "direct_role",
            systemCode: input.system.code,
            systemName: input.system.name,
            ...(accountId !== null ? { accountId: Number(accountId) } : {}),
            externalId: drift.external_id,
            ...(drift.person_id !== null ? { personId: Number(drift.person_id) } : {}),
          },
        },
        { clock: input.clock, secretValues: input.secretValues },
      );
      continue;
    }
    stillOpenDirectRoles.add(accountId);
    if (driftDetailsKey(parseDriftDetails(drift.details)) !== driftDetailsKey(observed.details)) {
      await trx
        .updateTable("drift_event")
        .set({ details: JSON.stringify(observed.details), last_error: null })
        .where("id", "=", drift.id)
        .where("resolved_at", "is", null)
        .execute();
    }
  }

  for (const [key, observation] of input.extra) {
    if (stillOpenExtra.has(key)) {
      continue;
    }
    inserted.push({
      run_id: input.runId,
      entitlement_id: observation.entitlementId,
      kind: "extra",
      external_account_id: observation.accountId,
      grant_id: null,
      detected_at: input.now,
      details: JSON.stringify({ actualLevel: observation.actualLevel }),
      ...(observation.unmanaged ? { last_error: "unmanaged_access" } : {}),
    });
    counts.newExtraFound += 1;
    if (observation.notify) {
      counts.newNotifiableExtraFound += 1;
    }
  }

  for (const [grantId, observation] of input.missing) {
    if (stillOpenMissing.has(grantId)) {
      continue;
    }
    inserted.push({
      run_id: input.runId,
      entitlement_id: observation.entitlementId,
      kind: "missing",
      external_account_id: null,
      grant_id: grantId,
      detected_at: input.now,
      details: JSON.stringify(observation.details),
    });
    counts.newMissingFound += 1;
  }

  for (const [entitlementId, observation] of input.objects) {
    if (observation === null || stillOpenObjects.has(entitlementId)) {
      continue;
    }
    inserted.push({
      run_id: input.runId,
      entitlement_id: entitlementId,
      kind: "object",
      external_account_id: null,
      grant_id: null,
      detected_at: input.now,
      details: JSON.stringify(observation.details),
      last_error: observation.lastError,
    });
    counts.newObjectFound += 1;
  }

  for (const [accountId, observation] of input.accounts) {
    if (stillOpenAccounts.has(accountId) || input.inFlightAccountIds.has(accountId)) {
      continue;
    }
    inserted.push({
      run_id: input.runId,
      entitlement_id: null,
      kind: "account",
      external_account_id: accountId,
      grant_id: null,
      detected_at: input.now,
      details: JSON.stringify(observation.details),
    });
    counts.newAccountFound += 1;
  }

  for (const [accountId, observation] of input.directRoles) {
    if (stillOpenDirectRoles.has(accountId)) {
      continue;
    }
    inserted.push({
      run_id: input.runId,
      entitlement_id: null,
      kind: "direct_role",
      external_account_id: accountId,
      grant_id: null,
      detected_at: input.now,
      details: JSON.stringify(observation.details),
    });
    counts.newDirectRoleFound += 1;
  }

  if (inserted.length > 0) {
    await trx.insertInto("drift_event").values(inserted).execute();
  }

  return counts;
}

async function enqueueEnforceTasks(
  trx: Trx,
  outbox: OutboxService,
  enforceEntitlementIds: readonly string[],
  applyRevisions: ReadonlyMap<string, number>,
  objectObservations: ObjectObservations,
): Promise<number> {
  if (enforceEntitlementIds.length === 0) {
    return 0;
  }

  const openDrifts = await trx
    .selectFrom("drift_event")
    .leftJoin("access_grant", "access_grant.id", "drift_event.grant_id")
    .select([
      "drift_event.id",
      "drift_event.kind",
      "drift_event.entitlement_id",
      "drift_event.grant_id",
      "drift_event.details",
      "drift_event.last_error",
      "access_grant.status as grant_status",
      "access_grant.expires_at as grant_expires_at",
    ])
    .where("drift_event.resolved_at", "is", null)
    .where("drift_event.entitlement_id", "in", [...enforceEntitlementIds])
    .orderBy("drift_event.id", "asc")
    .execute();

  const missingGroups = new Set(
    openDrifts
      .filter((drift) => drift.kind === "object" && parseDriftDetails(drift.details).group_missing)
      .map((drift) => drift.entitlement_id),
  );
  let enforced = 0;
  for (const drift of openDrifts) {
    // Leave failed drift items until snapshot observation changes or an admin retries manually.
    if (drift.last_error !== null) {
      continue;
    }

    if (drift.kind === "extra") {
      await outbox.enqueue(trx, {
        operation: "resolve_drift",
        driftEventId: drift.id,
        requestedBy: null,
      });
      enforced += 1;
      continue;
    }

    if (drift.kind === "account" || drift.entitlement_id === null) {
      continue;
    }

    const revision = applyRevisions.get(drift.entitlement_id);
    if (drift.kind === "object") {
      if (revision !== undefined && objectObservations.get(drift.entitlement_id)) {
        await outbox.enqueue(trx, {
          operation: "apply_entitlement",
          entitlementId: drift.entitlement_id,
          revision,
          requestedBy: null,
        });
        enforced += 1;
      }
      continue;
    }

    if (
      missingGroups.has(drift.entitlement_id) ||
      (revision !== undefined && parseDriftDetails(drift.details).group_missing)
    ) {
      continue;
    }

    if (drift.kind === "missing" && drift.grant_id !== null && drift.grant_status === "active") {
      await outbox.enqueue(trx, {
        operation: "sync_grant",
        grantId: drift.grant_id,
        grantStatus: "active",
        expiresAt: drift.grant_expires_at,
        requestedBy: null,
      });
      enforced += 1;
    }
  }

  return enforced;
}

async function enqueueAccountEnforceTasks(
  trx: Trx,
  input: {
    outbox: OutboxService;
    system: { readonly id: string; readonly code: string; readonly name: string };
    schema?: ConnectorSchema;
    observations: ReadonlyMap<string, AccountStateObservation>;
    inFlightAccountIds: ReadonlySet<string>;
    clock: Clock;
    secretValues: readonly string[];
  },
): Promise<number> {
  if (input.observations.size === 0) {
    return 0;
  }
  const canEnable = input.schema?.capabilities.includes("enableAccount") ?? false;
  const canDisable = input.schema?.capabilities.includes("disableAccount") ?? false;
  if (!canEnable && !canDisable) {
    return 0;
  }

  const openAccountDrifts = await trx
    .selectFrom("drift_event")
    .innerJoin("external_account", "external_account.id", "drift_event.external_account_id")
    .select([
      "drift_event.id",
      "drift_event.external_account_id",
      "drift_event.last_error",
      "external_account.person_id",
    ])
    .where("drift_event.resolved_at", "is", null)
    .where("drift_event.kind", "=", "account")
    .where("external_account.system_id", "=", input.system.id)
    .orderBy("drift_event.id", "asc")
    .execute();

  const enqueuedAudits: {
    readonly driftId: string;
    readonly operation: "enable_account" | "disable_account";
    readonly taskId: string;
    readonly accountId: string;
    readonly personId: string;
  }[] = [];

  for (const drift of openAccountDrifts) {
    // Pause automatic enforcement after a permanent/exhausted failure until observation changes.
    if (drift.last_error !== null) {
      continue;
    }
    const accountId = drift.external_account_id;
    const personId = drift.person_id;
    if (accountId === null || personId === null || input.inFlightAccountIds.has(accountId)) {
      continue;
    }
    const observed = input.observations.get(accountId);
    if (!observed) {
      continue;
    }

    const { actualEnabled, expectedEnabled } = observed.details.accountState;
    let operation: "enable_account" | "disable_account" | undefined;
    if (expectedEnabled && !actualEnabled) {
      operation = canEnable ? "enable_account" : undefined;
    } else if (!expectedEnabled && actualEnabled) {
      operation = canDisable ? "disable_account" : undefined;
    }
    if (operation === undefined) {
      continue;
    }

    const idempotencyKey =
      operation === "disable_account"
        ? outboxIdempotencyKey.disableAccount(personId, input.system.id, drift.id)
        : outboxIdempotencyKey.enableAccount(personId, input.system.id, drift.id);
    const task = await input.outbox.enqueue(trx, {
      operation,
      personId,
      systemId: input.system.id,
      idempotencyKey,
      payload: { driftEventId: Number(drift.id) },
      requestedBy: null,
    });

    enqueuedAudits.push({
      driftId: drift.id,
      operation,
      taskId: task.id,
      accountId,
      personId,
    });
  }

  for (const entry of enqueuedAudits) {
    await audit(
      trx,
      SYSTEM_ACTOR,
      {
        action: AUDIT_ACTION.DRIFT_ENFORCE_ENQUEUED,
        objectType: AUDIT_OBJECT_TYPE.DRIFT_EVENT,
        objectId: Number(entry.driftId),
        details: {
          mode: "automatic",
          operation: entry.operation,
          taskId: Number(entry.taskId),
          systemCode: input.system.code,
          systemName: input.system.name,
          accountId: Number(entry.accountId),
          personId: Number(entry.personId),
        },
      },
      { clock: input.clock, secretValues: input.secretValues },
    );
  }

  return enqueuedAudits.length;
}

async function enqueueDirectRoleEnforceTasks(
  trx: Trx,
  input: {
    outbox: OutboxService;
    system: { readonly id: string; readonly code: string; readonly name: string };
    ceiling: ReconcileMode;
    clock: Clock;
    secretValues: readonly string[];
  },
): Promise<number> {
  const openDrifts = await trx
    .selectFrom("drift_event")
    .innerJoin("external_account", "external_account.id", "drift_event.external_account_id")
    .select([
      "drift_event.id",
      "drift_event.external_account_id",
      "drift_event.last_error",
      "drift_event.details",
      "external_account.person_id",
    ])
    .where("drift_event.resolved_at", "is", null)
    .where("drift_event.kind", "=", "direct_role")
    .where("external_account.system_id", "=", input.system.id)
    .orderBy("drift_event.id", "asc")
    .execute();

  const withoutError = openDrifts.filter(
    (drift) => drift.last_error === null && drift.external_account_id !== null,
  );
  if (withoutError.length === 0) {
    return 0;
  }
  const carriers = await loadCatalogRoleCarriers(trx, input.system.id);
  const candidates = withoutError.filter(
    (drift) =>
      resolveDirectRoleEffectiveMode(
        carriers,
        parseDriftDetails(drift.details).catalogRoles ?? [],
        { systemCeiling: input.ceiling },
      ).mode === "enforce",
  );
  if (candidates.length === 0) {
    return 0;
  }

  const inFlightRows = await trx
    .selectFrom("outbox_task")
    .select("drift_event_id")
    .where("operation", "=", "resolve_drift")
    .where("status", "=", "queued")
    .where(
      "drift_event_id",
      "in",
      candidates.map((drift) => drift.id),
    )
    .execute();
  const inFlightDriftIds = new Set(
    inFlightRows.map((row) => row.drift_event_id).filter((id): id is string => id !== null),
  );

  let enforced = 0;
  for (const drift of candidates) {
    if (drift.external_account_id === null || inFlightDriftIds.has(drift.id)) {
      continue;
    }
    const task = await input.outbox.enqueue(trx, {
      operation: "resolve_drift",
      driftEventId: drift.id,
      requestedBy: null,
    });
    await audit(
      trx,
      SYSTEM_ACTOR,
      {
        action: AUDIT_ACTION.DRIFT_ENFORCE_ENQUEUED,
        objectType: AUDIT_OBJECT_TYPE.DRIFT_EVENT,
        objectId: Number(drift.id),
        details: {
          mode: "automatic",
          kind: "direct_role",
          operation: "resolve_drift",
          taskId: Number(task.id),
          systemCode: input.system.code,
          systemName: input.system.name,
          accountId: Number(drift.external_account_id),
          ...(drift.person_id !== null ? { personId: Number(drift.person_id) } : {}),
        },
      },
      { clock: input.clock, secretValues: input.secretValues },
    );
    enforced += 1;
  }

  return enforced;
}

const RESTORE_IN_FLIGHT_OPERATIONS: readonly AccountOutboxOperation[] = [
  "ensure_account",
  "enable_account",
  "disable_account",
];

function whereActiveUnexpiredEnforceGrant<O>(
  qb: SelectQueryBuilder<DB, "access_grant", O>,
  enforceTargetIds: readonly string[],
  now: Date,
): SelectQueryBuilder<DB, "access_grant", O> {
  return qb
    .where("access_grant.status", "=", "active")
    .where("access_grant.entitlement_id", "in", [...enforceTargetIds])
    .where((grantEb) =>
      grantEb.or([
        grantEb("access_grant.expires_at", "is", null),
        grantEb("access_grant.expires_at", ">", now),
      ]),
    );
}

async function loadPersonIdsWithActiveEnforceGrants(
  trx: Trx,
  personIds: readonly string[],
  enforceTargetIds: readonly string[],
  now: Date,
): Promise<ReadonlySet<string>> {
  if (personIds.length === 0 || enforceTargetIds.length === 0) {
    return new Set();
  }
  const rows = await whereActiveUnexpiredEnforceGrant(
    trx.selectFrom("access_grant").select("person_id").distinct(),
    enforceTargetIds,
    now,
  )
    .where("access_grant.person_id", "in", [...personIds])
    .execute();
  return new Set(rows.map((row) => row.person_id));
}

function isRestoreCandidateProtected(input: {
  readonly personId: string;
  readonly personEmail: string | null;
  readonly account: { readonly external_id: string; readonly login: string | null };
  readonly activeAdmins: ActiveAdminProtection;
  readonly protectedSet: ReadonlySet<string>;
  readonly excludedSet: ReadonlySet<string>;
}): boolean {
  const personEmail = input.personEmail?.trim() || undefined;
  return (
    input.activeAdmins.adminPersonIds.has(input.personId) ||
    matchesAccountIdentifierSet(input.account, personEmail, input.activeAdmins.adminEmails) ||
    matchesAccountIdentifierSet(input.account, personEmail, input.protectedSet) ||
    matchesAccountIdentifierSet(input.account, undefined, input.excludedSet)
  );
}

async function restoreDeletedAccounts(
  trx: Trx,
  input: {
    readonly system: { readonly id: string; readonly code: string; readonly name: string };
    readonly enforceTargetIds: readonly string[];
    readonly options: ReconcileRunOptions;
    readonly now: Date;
    readonly secretValues: readonly string[];
  },
): Promise<void> {
  const { options, system, enforceTargetIds, now, secretValues } = input;
  if (
    options.ceiling !== "enforce" ||
    options.outbox === undefined ||
    options.reconcileRestoreDeletedAccounts === false ||
    options.identitySystem === undefined ||
    system.code === options.identitySystem ||
    options.schema?.capabilities.includes("ensureAccount") !== true ||
    options.accountDirectory === "derived" ||
    options.schema?.accountDirectory === "derived" ||
    enforceTargetIds.length === 0
  ) {
    return;
  }

  const hasAccountSnapshot = await trx
    .selectFrom("external_object")
    .select("id")
    .where("system_id", "=", system.id)
    .where("kind", "=", "account")
    .limit(1)
    .executeTakeFirst();
  if (!hasAccountSnapshot) {
    return;
  }

  const [candidates, inFlightPersonIds, activeAdmins] = await Promise.all([
    trx
      .selectFrom("external_account")
      .innerJoin("person", "person.id", "external_account.person_id")
      .select([
        "external_account.id",
        "external_account.external_id",
        "external_account.login",
        "external_account.person_id",
        "external_account.created_at",
        "person.email as person_email",
      ])
      .where("external_account.system_id", "=", system.id)
      .where("external_account.person_id", "is not", null)
      .where("external_account.disabled_at", "is", null)
      .where("person.status", "=", "active")
      .where("person.merged_into", "is", null)
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom("external_object as snap_acc")
              .select("snap_acc.id")
              .whereRef("snap_acc.system_id", "=", "external_account.system_id")
              .where("snap_acc.kind", "=", "account")
              .where("snap_acc.parent_external_id", "=", "")
              .whereRef("snap_acc.external_id", "=", "external_account.external_id"),
          ),
        ),
      )
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom("external_object as snap_mem")
              .select("snap_mem.id")
              .whereRef("snap_mem.system_id", "=", "external_account.system_id")
              .where("snap_mem.kind", "=", "membership")
              .whereRef("snap_mem.external_id", "=", "external_account.external_id"),
          ),
        ),
      )
      .where((eb) =>
        eb.exists(
          whereActiveUnexpiredEnforceGrant(
            eb
              .selectFrom("access_grant")
              .select("access_grant.id")
              .whereRef("access_grant.person_id", "=", "external_account.person_id"),
            enforceTargetIds,
            now,
          ),
        ),
      )
      .orderBy("external_account.id", "asc")
      .execute(),
    loadInFlightAccountPersonIds(trx, {
      systemId: system.id,
      operations: RESTORE_IN_FLIGHT_OPERATIONS,
      snapshotAt: options.snapshotAt,
    }),
    loadActiveAdminProtection(trx, now),
  ]);

  if (candidates.length === 0) {
    return;
  }

  const protectedSet = normalizeAccountIdentifiers([
    ...(options.protectedAccounts ?? []),
    ...(options.membershipProtectedAccounts ?? []),
  ]);
  const excludedSet = normalizeAccountIdentifiers(options.excludedAccounts ?? []);

  const qualifying = candidates.filter((account) => {
    if (account.person_id === null || inFlightPersonIds.has(account.person_id)) {
      return false;
    }
    if (options.snapshotAt && account.created_at.getTime() > options.snapshotAt.getTime()) {
      return false;
    }
    return !isRestoreCandidateProtected({
      personId: account.person_id,
      personEmail: account.person_email,
      account,
      activeAdmins,
      protectedSet,
      excludedSet,
    });
  });

  if (qualifying.length === 0) {
    return;
  }

  // Follow the global lock order: target_system -> person (by id) -> drift_event (by id) ->
  // external_account (by id).
  const personIds = [
    ...new Set(qualifying.map((row) => row.person_id).filter((id): id is string => id !== null)),
  ].sort((a, b) => Number(a) - Number(b));
  const lockedPeople = await trx
    .selectFrom("person")
    .select(["id", "status", "merged_into", "email", "login", "full_name"])
    .where("id", "in", personIds)
    .orderBy("id", "asc")
    .forShare()
    .execute();
  const lockedPersonById = new Map(lockedPeople.map((row) => [row.id, row]));

  // Open drift rows before their accounts, the order manual unlink and drift actions take.
  await trx
    .selectFrom("drift_event")
    .select("id")
    .where(
      "external_account_id",
      "in",
      qualifying.map((row) => row.id),
    )
    .where("resolved_at", "is", null)
    .orderBy("id", "asc")
    .forUpdate()
    .execute();

  const lockedAccounts = await trx
    .selectFrom("external_account")
    .select(["id", "person_id", "disabled_at", "external_id", "login", "created_at"])
    .where(
      "id",
      "in",
      qualifying.map((row) => row.id),
    )
    .orderBy("id", "asc")
    .forUpdate()
    .execute();
  const lockedAccountById = new Map(lockedAccounts.map((row) => [row.id, row]));

  const lockedEligible = qualifying.flatMap((candidate) => {
    if (candidate.person_id === null) {
      return [];
    }
    const lockedPerson = lockedPersonById.get(candidate.person_id);
    const lockedAccount = lockedAccountById.get(candidate.id);
    if (
      !lockedPerson ||
      !lockedAccount ||
      lockedPerson.status !== "active" ||
      lockedPerson.merged_into !== null ||
      lockedAccount.person_id !== candidate.person_id ||
      lockedAccount.disabled_at !== null ||
      (options.snapshotAt && lockedAccount.created_at.getTime() > options.snapshotAt.getTime())
    ) {
      return [];
    }
    return [{ person: lockedPerson, account: lockedAccount }];
  });

  if (lockedEligible.length === 0) {
    return;
  }

  const lockedPersonIds = [...new Set(lockedEligible.map((entry) => entry.person.id))];
  const [freshInFlightPersonIds, freshActiveAdmins, activeGrantPersonIds] = await Promise.all([
    loadInFlightAccountPersonIds(trx, {
      systemId: system.id,
      operations: RESTORE_IN_FLIGHT_OPERATIONS,
      snapshotAt: options.snapshotAt,
      personIds: lockedPersonIds,
    }),
    loadActiveAdminProtection(trx, now),
    loadPersonIdsWithActiveEnforceGrants(trx, lockedPersonIds, enforceTargetIds, now),
  ]);

  for (const { person, account } of lockedEligible) {
    if (
      freshInFlightPersonIds.has(person.id) ||
      !activeGrantPersonIds.has(person.id) ||
      isRestoreCandidateProtected({
        personId: person.id,
        personEmail: person.email,
        account,
        activeAdmins: freshActiveAdmins,
        protectedSet,
        excludedSet,
      })
    ) {
      continue;
    }

    await unlinkExternalAccount(trx, {
      accountId: account.id,
      personId: person.id,
      systemId: system.id,
      now,
      missingInSnapshot: true,
      entitlementIds: enforceTargetIds,
    });
    await audit(
      trx,
      SYSTEM_ACTOR,
      {
        action: AUDIT_ACTION.EXTERNAL_ACCOUNT_UNLINKED,
        objectType: AUDIT_OBJECT_TYPE.EXTERNAL_ACCOUNT,
        objectId: Number(account.id),
        details: {
          method: "reconcile_deleted_restore",
          systemCode: system.code,
          systemName: system.name,
          externalId: account.external_id,
          accountLogin: account.login ?? undefined,
          personId: Number(person.id),
          personLogin: person.login,
          personName: person.full_name,
        },
      },
      { clock: options.clock, secretValues },
    );
  }
}

export async function runSystemReconcile(
  db: DopuskDatabase,
  systemId: string,
  options: ReconcileRunOptions,
): Promise<ReconcileRunResult> {
  if (options.ceiling === "off") {
    return { status: "skipped", reason: "ceiling_off" };
  }

  const now = options.clock.now();
  const secretValues = options.secretValues ?? [];
  let committedTrx: Trx | undefined;

  try {
    const result = await db.transaction().execute(async (trx): Promise<ReconcileRunResult> => {
      committedTrx = trx;
      const system = await trx
        .selectFrom("target_system")
        .select(["id", "code", "name", "connector_type"])
        .where("id", "=", systemId)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!system) {
        throw new AppError("not_found", `Target system ${systemId} not found`);
      }

      const run = await trx
        .insertInto("reconcile_run")
        .values({
          system_id: systemId,
          started_at: now,
          status: "running",
          ceiling: options.ceiling,
        })
        .returning("id")
        .executeTakeFirstOrThrow();

      const targets = (
        await trx
          .selectFrom("entitlement")
          .select(["id", "revision", "reconcile_mode", "managed_by", "external_ref", "retired_at"])
          .where("system_id", "=", systemId)
          .where("reconcile_mode", "!=", "off")
          .execute()
      ).map((row) => parseTarget(row, options));
      const protectedSet = normalizeAccountIdentifiers(options.membershipProtectedAccounts ?? []);

      const enforceTargetIds = targets
        .filter(
          (target) =>
            resolveEffectiveReconcileMode({
              entitlementMode: target.reconcileMode,
              systemCeiling: options.ceiling,
            }).mode === "enforce",
        )
        .map((target) => target.id);
      await restoreDeletedAccounts(trx, {
        system,
        enforceTargetIds,
        options,
        now,
        secretValues,
      });

      const [observedEntitlements, observedAccounts, observedDirectRoles] = await Promise.all([
        targets.length > 0
          ? observeDrift(trx, systemId, targets, protectedSet, options, now)
          : Promise.resolve({
              extra: new Map<string, ExtraObservation>(),
              missing: new Map<string, MissingObservation>(),
              objects: new Map() as ObjectObservations,
              groups: new Map<string, Json>(),
            }),
        observeAccountStateDrift(trx, {
          systemId,
          accountDirectory: options.accountDirectory,
          snapshotAt: options.snapshotAt,
          now,
          protectedAccounts: options.protectedAccounts,
          membershipProtectedAccounts: options.membershipProtectedAccounts,
          excludedAccounts: options.excludedAccounts,
        }),
        observeDirectRoleDrift(trx, {
          systemId,
          connectorType: system.connector_type,
          directRoles: options.directRoles,
          now,
          protectedAccounts: options.protectedAccounts,
          membershipProtectedAccounts: options.membershipProtectedAccounts,
          excludedAccounts: options.excludedAccounts,
        }),
      ]);

      const counts = await applyObservations(trx, {
        runId: run.id,
        systemId,
        system,
        entitlementIds: targets.map((target) => target.id),
        now,
        clock: options.clock,
        secretValues,
        extra: observedEntitlements.extra,
        missing: observedEntitlements.missing,
        objects: observedEntitlements.objects,
        accounts: observedAccounts.observations,
        directRoles: observedDirectRoles,
        inFlightAccountIds: observedAccounts.inFlightAccountIds,
      });

      let enforced = 0;
      if (options.outbox) {
        if (targets.length > 0) {
          const enforceTargets = targets.filter(
            (target) =>
              resolveEffectiveReconcileMode({
                entitlementMode: target.reconcileMode,
                systemCeiling: options.ceiling,
              }).mode === "enforce" &&
              !groupEnforceBlock(
                options.schema,
                target.object === null ? undefined : observedEntitlements.groups.get(target.object),
              ),
          );
          const applyTargets = options.schema?.capabilities.includes("ensureEntitlement")
            ? enforceTargets.filter((target) => target.objectRef !== undefined)
            : [];
          enforced += await enqueueEnforceTasks(
            trx,
            options.outbox,
            enforceTargets.map((target) => target.id),
            new Map(applyTargets.map((target) => [target.id, target.revision])),
            observedEntitlements.objects,
          );
        }
        if (options.ceiling === "enforce") {
          const passwordAccounts = await trx
            .selectFrom("yandex_mdb_password_state as state")
            .innerJoin("external_account as account", "account.id", "state.external_account_id")
            .select(["account.id", "state.access_period"])
            .where("account.system_id", "=", systemId)
            .where("state.role_oid", "is not", null)
            .execute();
          for (const account of passwordAccounts) {
            const targets = await passwordRecoveryTargets(trx, {
              accountId: account.id,
              systemId,
              ceiling: options.ceiling,
              now,
            });
            if (targets.length === 0) continue;
            await options.outbox.enqueue(trx, {
              operation: "remove_account_access",
              systemId,
              externalAccountId: account.id,
              idempotencyKey: `yandex_password_end:${account.id}:${account.access_period}`,
              payload: { mdbEndRecovery: true },
              requestedBy: null,
            });
            enforced += 1;
          }
          enforced += await enqueueAccountEnforceTasks(trx, {
            outbox: options.outbox,
            system,
            schema: options.schema,
            observations: observedAccounts.observations,
            inFlightAccountIds: observedAccounts.inFlightAccountIds,
            clock: options.clock,
            secretValues,
          });
          if (
            system.connector_type === KEYCLOAK_CONNECTOR_TYPE &&
            (options.directRoles?.mode ?? "remove") !== "ignore"
          ) {
            enforced += await enqueueDirectRoleEnforceTasks(trx, {
              outbox: options.outbox,
              system,
              ceiling: options.ceiling,
              clock: options.clock,
              secretValues,
            });
          }
        }
      }

      await trx
        .updateTable("reconcile_run")
        .set({
          status: "done",
          finished_at: options.clock.now(),
          entitlements_checked: counts.entitlementsChecked,
          extra_found: counts.extraFound,
          missing_found: counts.missingFound,
          object_found: counts.objectFound,
          account_found: counts.accountFound,
          direct_role_found: counts.directRoleFound,
          enforced,
        })
        .where("id", "=", run.id)
        .execute();

      const { newNotifiableExtraFound, ...runCounts } = counts;
      if (
        options.notify &&
        newNotifiableExtraFound +
          counts.newMissingFound +
          counts.newObjectFound +
          counts.newAccountFound >
          0
      ) {
        await options.notify(trx, {
          event: "drift.detected",
          dedupeKey: `drift.detected:${run.id}`,
          payload: {
            systemName: system.name,
            detectedAt: now.toISOString(),
            extraCount: newNotifiableExtraFound,
            missingCount: counts.newMissingFound,
            objectCount: counts.newObjectFound,
            accountCount: counts.newAccountFound,
          },
        });
      }

      return { status: "done", runId: run.id, ...runCounts, enforced };
    });
    if (committedTrx) {
      flushTransactionAuditLogs(committedTrx, options.logger);
    }
    return result;
  } catch (error) {
    // There is no system to attach a failed run to.
    if (error instanceof AppError && error.code === "not_found") {
      throw error;
    }
    const message = redactSecrets(
      error instanceof Error ? error.message : String(error),
      secretValues,
    );
    await db
      .insertInto("reconcile_run")
      .values({
        system_id: systemId,
        started_at: now,
        finished_at: options.clock.now(),
        status: "failed",
        ceiling: options.ceiling,
        error: message,
      })
      .execute();
    return { status: "failed", error: message };
  }
}

export interface StartupReconcileAuditDeps {
  readonly config: AppConfig;
  readonly db: DopuskDatabase;
  readonly clock: Clock;
  readonly secretValues?: readonly string[];
  readonly logger?: WorkerLogger;
}

const SYSTEM_ACTOR: Actor = { kind: "system", login: "system" };

function readAuditAfterValue(details: Json): string | null {
  if (isPlainRecord(details)) {
    const after = details.after;
    return typeof after === "string" ? after : null;
  }
  return null;
}

export async function recordStartupReconcileCeilings(
  deps: StartupReconcileAuditDeps,
): Promise<void> {
  const secretValues = deps.secretValues ?? [];
  let committedTrx: Trx | undefined;

  await deps.db.transaction().execute(async (trx) => {
    committedTrx = trx;
    await sql`SELECT pg_advisory_xact_lock(hashtext('dopusk.reconcile.startup_ceilings'))`.execute(
      trx,
    );

    const lastGlobal = await trx
      .selectFrom("audit_event")
      .select(["id", "details"])
      .where("action", "=", AUDIT_ACTION.SETTINGS_CHANGED)
      .where("object_type", "=", AUDIT_OBJECT_TYPE.SETTING)
      .where(sql<boolean>`${sql.ref("details")}->>'source' = 'config'`)
      .where(sql<boolean>`${sql.ref("details")}->>'setting' = 'reconcileCeiling'`)
      .orderBy("id", "desc")
      .limit(1)
      .executeTakeFirst();

    const previousGlobal = lastGlobal ? readAuditAfterValue(lastGlobal.details) : null;
    const currentGlobal = deps.config.reconcileCeiling ?? null;
    if (
      (lastGlobal === undefined && currentGlobal !== null) ||
      (lastGlobal !== undefined && previousGlobal !== currentGlobal)
    ) {
      await audit(
        trx,
        SYSTEM_ACTOR,
        {
          action: AUDIT_ACTION.SETTINGS_CHANGED,
          objectType: AUDIT_OBJECT_TYPE.SETTING,
          details: {
            source: "config",
            setting: "reconcileCeiling",
            before: previousGlobal,
            after: currentGlobal,
          },
        },
        { clock: deps.clock, secretValues },
      );
    }

    if (deps.config.systems.length === 0) {
      return;
    }

    const dbSystems = await trx
      .selectFrom("target_system")
      .select(["id", "code"])
      .where(
        "code",
        "in",
        deps.config.systems.map((system) => system.code),
      )
      .execute();
    const systemIdByCode = new Map(dbSystems.map((row) => [row.code, row.id]));

    for (const system of deps.config.systems) {
      const systemId = systemIdByCode.get(system.code);
      if (!systemId) {
        continue;
      }

      const lastSystem = await trx
        .selectFrom("audit_event")
        .select(["id", "details"])
        .where("action", "=", AUDIT_ACTION.SETTINGS_CHANGED)
        .where("object_type", "=", AUDIT_OBJECT_TYPE.TARGET_SYSTEM)
        .where("object_id", "=", systemId)
        .where(sql<boolean>`${sql.ref("details")}->>'source' = 'config'`)
        .orderBy("id", "desc")
        .limit(1)
        .executeTakeFirst();

      const previousSystem = lastSystem ? readAuditAfterValue(lastSystem.details) : null;
      const currentSystem = getEffectiveSystemCeiling(
        system.reconcileCeiling,
        deps.config.reconcileCeiling,
      );
      if (previousSystem !== currentSystem) {
        await audit(
          trx,
          SYSTEM_ACTOR,
          {
            action: AUDIT_ACTION.SETTINGS_CHANGED,
            objectType: AUDIT_OBJECT_TYPE.TARGET_SYSTEM,
            objectId: Number(systemId),
            details: {
              source: "config",
              systemCode: system.code,
              configuredCeiling: system.reconcileCeiling,
              before: previousSystem,
              after: currentSystem,
            },
          },
          { clock: deps.clock, secretValues },
        );
      }
    }
  });

  if (committedTrx) {
    flushTransactionAuditLogs(committedTrx, deps.logger);
  }
}
