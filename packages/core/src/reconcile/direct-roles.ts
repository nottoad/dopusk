import type { ReconcileMode, ReconcileOverride } from "@dopusk/config";
import {
  canonicalRoleName,
  KEYCLOAK_CONNECTOR_TYPE,
  type KeycloakDirectRolesMode,
  keycloakDirectRolesSchema,
  parseDirectRoleId,
} from "@dopusk/connector-keycloak/schema";
import type { DB, DopuskDatabase, Json } from "@dopusk/db";
import type { Transaction } from "kysely";
import {
  loadActiveAdminProtection,
  matchesAccountIdentifierSet,
  normalizeAccountIdentifiers,
} from "./account-state";
import {
  type EffectiveReconcileMode,
  normalizeReconcileMode,
  resolveEffectiveReconcileMode,
} from "./mode";

export interface DirectRoleCompositeSource {
  readonly directRole: string;
  readonly catalogRoles: readonly string[];
}

export interface DirectRoleDriftDetails {
  readonly directRoles: readonly string[];
  readonly catalogRoles: readonly string[];
  readonly viaComposite?: readonly DirectRoleCompositeSource[];
}

export interface DirectRoleObservation {
  readonly accountId: string;
  readonly externalId: string;
  readonly personId: string | null;
  readonly details: DirectRoleDriftDetails;
}

function isPlainRecord(value: Json | undefined): value is { [key: string]: Json | undefined } {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readBoolean(attrs: Json | undefined, key: string): boolean | undefined {
  if (!isPlainRecord(attrs)) {
    return undefined;
  }
  const value = attrs[key];
  return typeof value === "boolean" ? value : undefined;
}

function readEmail(attrs: Json | undefined): string | undefined {
  if (!isPlainRecord(attrs) || typeof attrs.email !== "string") {
    return undefined;
  }
  const trimmed = attrs.email.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeRoleKey(raw: string): string {
  return parseDirectRoleId(raw) ?? raw.trim();
}

function canonicalSnapshotRoleKey(externalId: string, attrs: Json | undefined): string {
  if (!isPlainRecord(attrs) || typeof attrs.role !== "string") {
    return normalizeRoleKey(externalId);
  }
  const role = canonicalRoleName(attrs.role);
  if (role.length === 0) {
    return normalizeRoleKey(externalId);
  }
  if (attrs.scope === "realm") {
    return `realm:${role}`;
  }
  if (attrs.scope === "client" && typeof attrs.client === "string") {
    const client = canonicalRoleName(attrs.client);
    if (client.length > 0) {
      return `client:${client}:${role}`;
    }
  }
  return normalizeRoleKey(externalId);
}

export function extractCatalogRoleKeys(externalRef: Json): string[] {
  if (!isPlainRecord(externalRef)) {
    return [];
  }
  const keys = new Set<string>();
  if (Array.isArray(externalRef.realmRoles)) {
    for (const role of externalRef.realmRoles) {
      if (typeof role === "string") {
        const name = canonicalRoleName(role);
        if (name.length > 0) {
          keys.add(`realm:${name}`);
        }
      }
    }
  }
  const clientRoles = externalRef.clientRoles;
  if (Array.isArray(clientRoles)) {
    for (const entry of clientRoles) {
      if (
        isPlainRecord(entry) &&
        typeof entry.client === "string" &&
        typeof entry.role === "string"
      ) {
        const client = canonicalRoleName(entry.client);
        const role = canonicalRoleName(entry.role);
        if (client.length > 0 && role.length > 0) {
          keys.add(`client:${client}:${role}`);
        }
      }
    }
  } else if (isPlainRecord(clientRoles)) {
    for (const [rawClient, roles] of Object.entries(clientRoles)) {
      const client = canonicalRoleName(rawClient);
      if (client.length === 0 || !Array.isArray(roles)) {
        continue;
      }
      for (const rawRole of roles) {
        if (typeof rawRole === "string") {
          const role = canonicalRoleName(rawRole);
          if (role.length > 0) {
            keys.add(`client:${client}:${role}`);
          }
        }
      }
    }
  }
  return [...keys].sort();
}

function buildSnapshotRoleLookup(
  snapshotRoleRows: ReadonlyArray<{ external_id: string; attrs: Json }>,
): {
  defaultRoleKeys: Set<string>;
  defaultReachableKeys: Set<string>;
  compositeRolesByKey: Map<string, readonly string[]>;
} {
  const defaultRoleKeys = new Set<string>();
  const compositeRolesByKey = new Map<string, readonly string[]>();
  for (const row of snapshotRoleRows) {
    const key = canonicalSnapshotRoleKey(row.external_id, row.attrs);
    if (!isPlainRecord(row.attrs)) {
      continue;
    }
    if (row.attrs.isDefaultRole === true) {
      defaultRoleKeys.add(key);
    }
    if (Array.isArray(row.attrs.compositeRoles)) {
      const children = [
        ...new Set(
          row.attrs.compositeRoles
            .filter((value): value is string => typeof value === "string")
            .map(normalizeRoleKey),
        ),
      ].sort();
      if (children.length > 0) {
        compositeRolesByKey.set(key, children);
      }
    }
  }
  const defaultReachableKeys = new Set<string>(defaultRoleKeys);
  const queue = [...defaultRoleKeys];
  while (queue.length > 0) {
    const current = queue.shift();
    if (!current) {
      continue;
    }
    for (const child of compositeRolesByKey.get(current) ?? []) {
      if (!defaultReachableKeys.has(child)) {
        defaultReachableKeys.add(child);
        queue.push(child);
      }
    }
  }
  return { defaultRoleKeys, defaultReachableKeys, compositeRolesByKey };
}

export interface CatalogRoleCarrier {
  readonly mode: ReconcileMode;
  readonly roles: readonly string[];
}

// Entitlements in `off` are left out: their roles are not under reconciliation at all.
export async function loadCatalogRoleCarriers(
  db: DopuskDatabase | Transaction<DB>,
  systemId: string,
): Promise<CatalogRoleCarrier[]> {
  const rows = await db
    .selectFrom("entitlement")
    .select(["reconcile_mode", "external_ref"])
    .where("system_id", "=", systemId)
    .where("retired_at", "is", null)
    .where("reconcile_mode", "!=", "off")
    .execute();
  return rows
    .map((row) => ({
      mode: normalizeReconcileMode(row.reconcile_mode),
      roles: extractCatalogRoleKeys(row.external_ref),
    }))
    .filter((carrier) => carrier.roles.length > 0);
}

// A removal takes every given catalog role away, so each of them must still be carried by an
// entitlement outside `off`, and every such entitlement must be effectively `enforce`.
export function resolveDirectRoleEffectiveMode(
  carriers: readonly CatalogRoleCarrier[],
  catalogRoles: readonly string[],
  ceilings: {
    readonly systemCeiling?: ReconcileMode;
    readonly globalCeiling?: ReconcileOverride;
  },
): EffectiveReconcileMode {
  const wanted = new Set(catalogRoles);
  const covered = new Set<string>();
  let limited: EffectiveReconcileMode | undefined;
  for (const carrier of carriers) {
    const carried = carrier.roles.filter((role) => wanted.has(role));
    if (carried.length === 0) {
      continue;
    }
    for (const role of carried) {
      covered.add(role);
    }
    const effective = resolveEffectiveReconcileMode({
      entitlementMode: carrier.mode,
      ...ceilings,
    });
    if (effective.mode !== "enforce" && (limited === undefined || effective.mode === "off")) {
      limited = limited?.mode === "off" ? limited : effective;
    }
  }
  if (wanted.size === 0 || covered.size < wanted.size) {
    return { mode: "off", reason: "entitlement_mode" };
  }
  return limited ?? { mode: "enforce", reason: null };
}

export async function detectDefaultRoleCatalogRolesBySystem(
  db: DopuskDatabase | Transaction<DB>,
  systemIds: readonly string[],
): Promise<Map<string, string[]>> {
  const result = new Map<string, string[]>();
  if (systemIds.length === 0) {
    return result;
  }

  const [entitlements, snapshotRoles] = await Promise.all([
    db
      .selectFrom("entitlement")
      .select(["system_id", "external_ref"])
      .where("system_id", "in", [...systemIds])
      .where("retired_at", "is", null)
      .execute(),
    db
      .selectFrom("external_object")
      .select(["system_id", "external_id", "attrs"])
      .where("system_id", "in", [...systemIds])
      .where("kind", "=", "role")
      .execute(),
  ]);

  const catalogRolesBySystem = new Map<string, Set<string>>();
  for (const row of entitlements) {
    const set = catalogRolesBySystem.get(row.system_id) ?? new Set<string>();
    for (const key of extractCatalogRoleKeys(row.external_ref)) {
      set.add(key);
    }
    catalogRolesBySystem.set(row.system_id, set);
  }

  const rolesBySystem = new Map<string, Array<{ external_id: string; attrs: Json }>>();
  for (const row of snapshotRoles) {
    const list = rolesBySystem.get(row.system_id) ?? [];
    list.push({ external_id: row.external_id, attrs: row.attrs });
    rolesBySystem.set(row.system_id, list);
  }

  for (const [systemId, catalogRoles] of catalogRolesBySystem) {
    if (catalogRoles.size === 0) {
      continue;
    }
    const systemRoles = rolesBySystem.get(systemId);
    if (!systemRoles || systemRoles.length === 0) {
      continue;
    }
    const { defaultRoleKeys, defaultReachableKeys } = buildSnapshotRoleLookup(systemRoles);
    if (defaultRoleKeys.size === 0) {
      continue;
    }

    const nestedCatalogRoles = [...defaultReachableKeys]
      .filter((role) => catalogRoles.has(role))
      .sort();
    if (nestedCatalogRoles.length > 0) {
      result.set(systemId, nestedCatalogRoles);
    }
  }

  return result;
}

export async function observeDirectRoleDrift(
  trx: Transaction<DB>,
  input: {
    readonly systemId: string;
    readonly connectorType: string;
    readonly directRoles?: {
      readonly mode?: KeycloakDirectRolesMode;
      readonly keep?: readonly string[];
    };
    readonly now: Date;
    readonly protectedAccounts?: readonly string[];
    readonly membershipProtectedAccounts?: readonly string[];
    readonly excludedAccounts?: readonly string[];
  },
): Promise<ReadonlyMap<string, DirectRoleObservation>> {
  if (input.connectorType !== KEYCLOAK_CONNECTOR_TYPE) {
    return new Map();
  }
  const mode = input.directRoles?.mode ?? "remove";
  if (mode === "ignore") {
    return new Map();
  }

  const carriers = await loadCatalogRoleCarriers(trx, input.systemId);
  const catalogRoles = new Set(carriers.flatMap((carrier) => carrier.roles));
  if (catalogRoles.size === 0) {
    return new Map();
  }

  const [snapshotRoleRows, snapshotAccountRows, accountRows, activeAdmins] = await Promise.all([
    trx
      .selectFrom("external_object")
      .select(["external_id", "attrs"])
      .where("system_id", "=", input.systemId)
      .where("kind", "=", "role")
      .execute(),
    trx
      .selectFrom("external_object")
      .select(["external_id", "attrs"])
      .where("system_id", "=", input.systemId)
      .where("kind", "=", "account")
      .where("parent_external_id", "=", "")
      .execute(),
    trx
      .selectFrom("external_account")
      .leftJoin("person", "person.id", "external_account.person_id")
      .select([
        "external_account.id",
        "external_account.external_id",
        "external_account.login",
        "external_account.person_id",
        "person.email as person_email",
      ])
      .where("external_account.system_id", "=", input.systemId)
      .execute(),
    loadActiveAdminProtection(trx, input.now),
  ]);

  const { defaultReachableKeys, compositeRolesByKey } = buildSnapshotRoleLookup(snapshotRoleRows);

  const parsedKeep = keycloakDirectRolesSchema.shape.keep.safeParse(input.directRoles?.keep ?? []);
  const keepSet = new Set<string>(
    parsedKeep.success
      ? parsedKeep.data
      : (input.directRoles?.keep ?? []).map((entry) => normalizeRoleKey(entry)),
  );

  const snapshotByExternalId = new Map(
    snapshotAccountRows.map((row) => [row.external_id, row.attrs]),
  );
  const protectedSet = normalizeAccountIdentifiers([
    ...(input.protectedAccounts ?? []),
    ...(input.membershipProtectedAccounts ?? []),
  ]);
  const excludedSet = normalizeAccountIdentifiers(input.excludedAccounts ?? []);

  const observations = new Map<string, DirectRoleObservation>();
  for (const account of accountRows) {
    const snapshotAttrs = snapshotByExternalId.get(account.external_id);
    if (!isPlainRecord(snapshotAttrs)) {
      continue;
    }
    if (
      readBoolean(snapshotAttrs, "tokenAccount") === true ||
      readBoolean(snapshotAttrs, "bot") === true
    ) {
      continue;
    }

    const snapshotEmail = readEmail(snapshotAttrs);
    const personEmail = account.person_email?.trim() || undefined;
    if (
      (account.person_id !== null && activeAdmins.adminPersonIds.has(account.person_id)) ||
      matchesAccountIdentifierSet(account, snapshotEmail, activeAdmins.adminEmails) ||
      matchesAccountIdentifierSet(account, personEmail, activeAdmins.adminEmails) ||
      matchesAccountIdentifierSet(account, snapshotEmail, protectedSet) ||
      matchesAccountIdentifierSet(account, personEmail, protectedSet) ||
      matchesAccountIdentifierSet(account, undefined, excludedSet)
    ) {
      continue;
    }

    const rawDirectRoles = snapshotAttrs.directRoles;
    if (!Array.isArray(rawDirectRoles) || rawDirectRoles.length === 0) {
      continue;
    }
    const accountDirectRoles = [
      ...new Set(
        rawDirectRoles
          .filter((value): value is string => typeof value === "string")
          .map(normalizeRoleKey)
          .filter((value) => value.length > 0),
      ),
    ].sort();

    const matchedDirectRoles: string[] = [];
    const matchedCatalogRoles = new Set<string>();
    const viaComposite: DirectRoleCompositeSource[] = [];

    for (const directRole of accountDirectRoles) {
      if (defaultReachableKeys.has(directRole) || keepSet.has(directRole)) {
        continue;
      }
      const isDirectCatalog = catalogRoles.has(directRole);
      const compositeChildren = (compositeRolesByKey.get(directRole) ?? []).filter(
        (child) =>
          catalogRoles.has(child) && !defaultReachableKeys.has(child) && !keepSet.has(child),
      );
      if (!isDirectCatalog && compositeChildren.length === 0) {
        continue;
      }
      matchedDirectRoles.push(directRole);
      if (isDirectCatalog) {
        matchedCatalogRoles.add(directRole);
      }
      for (const child of compositeChildren) {
        matchedCatalogRoles.add(child);
      }
      if (compositeChildren.length > 0) {
        viaComposite.push({ directRole, catalogRoles: compositeChildren });
      }
    }

    if (matchedDirectRoles.length > 0) {
      observations.set(account.id, {
        accountId: account.id,
        externalId: account.external_id,
        personId: account.person_id,
        details: {
          directRoles: matchedDirectRoles,
          catalogRoles: [...matchedCatalogRoles].sort(),
          ...(viaComposite.length > 0 ? { viaComposite } : {}),
        },
      });
    }
  }

  return observations;
}
