import { normalizeEmail } from "@dopusk/config";
import type { DB, DopuskDatabase, Json } from "@dopusk/db";
import type { Transaction } from "kysely";
import { isUserBanned } from "../auth";

export interface AccountStateDetails {
  readonly actualEnabled: boolean;
  readonly expectedEnabled: boolean;
}

export interface AccountStateObservation {
  readonly details: {
    readonly accountState: AccountStateDetails;
  };
}

export interface ObservedAccountStates {
  readonly observations: ReadonlyMap<string, AccountStateObservation>;
  readonly inFlightAccountIds: ReadonlySet<string>;
}

export interface ActiveAdminProtection {
  readonly adminPersonIds: ReadonlySet<string>;
  readonly adminEmails: ReadonlySet<string>;
}

export type AccountOutboxOperation = "ensure_account" | "enable_account" | "disable_account";

export async function loadInFlightAccountPersonIds(
  trx: Transaction<DB>,
  input: {
    readonly systemId: string;
    readonly operations: readonly AccountOutboxOperation[];
    readonly snapshotAt?: Date;
    readonly personIds?: readonly string[];
  },
): Promise<ReadonlySet<string>> {
  if (input.personIds !== undefined && input.personIds.length === 0) {
    return new Set();
  }
  let query = trx
    .selectFrom("outbox_task")
    .select("person_id")
    .distinct()
    .where("system_id", "=", input.systemId)
    .where("operation", "in", [...input.operations])
    .where("person_id", "is not", null)
    .where((eb) =>
      input.snapshotAt
        ? eb.or([eb("status", "=", "queued"), eb("finished_at", ">", input.snapshotAt)])
        : eb("status", "=", "queued"),
    );
  if (input.personIds !== undefined) {
    query = query.where("person_id", "in", [...input.personIds]);
  }
  const rows = await query.execute();
  return new Set(rows.map((row) => row.person_id).filter((id): id is string => id !== null));
}

function isPlainRecord(value: Json | undefined): value is { [key: string]: Json | undefined } {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readEmail(attrs: Json | undefined): string | undefined {
  if (!isPlainRecord(attrs) || typeof attrs.email !== "string") {
    return undefined;
  }
  const trimmed = attrs.email.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readBoolean(attrs: Json | undefined, key: string): boolean | undefined {
  if (!isPlainRecord(attrs)) {
    return undefined;
  }
  const value = attrs[key];
  return typeof value === "boolean" ? value : undefined;
}

export function normalizeAccountIdentifiers(values: readonly string[]): ReadonlySet<string> {
  return new Set(
    values.map((value) => value.trim().toLowerCase()).filter((value) => value.length > 0),
  );
}

export function matchesAccountIdentifierSet(
  account: { external_id: string; login: string | null },
  email: string | undefined,
  identifierSet: ReadonlySet<string>,
): boolean {
  if (identifierSet.size === 0) {
    return false;
  }
  const identifiers = [account.external_id, account.login ?? undefined, email].filter(
    (identifier): identifier is string => identifier !== undefined,
  );
  return identifiers.some((identifier) => identifierSet.has(identifier.trim().toLowerCase()));
}

export async function loadActiveAdminProtection(
  db: DopuskDatabase | Transaction<DB>,
  now: Date,
  options?: { readonly bootstrapAdmin?: string | null },
): Promise<ActiveAdminProtection> {
  const adminRows = await db
    .selectFrom("auth_user")
    .leftJoin("person", "person.id", "auth_user.person_id")
    .select([
      "auth_user.email as auth_email",
      "auth_user.person_id as person_id",
      "auth_user.banned as banned",
      "auth_user.ban_expires as ban_expires",
      "person.email as person_email",
      "person.status as person_status",
    ])
    .where("auth_user.role", "=", "admin")
    .execute();

  const adminPersonIds = new Set<string>();
  const adminEmails = new Set<string>();
  for (const row of adminRows) {
    if (row.person_status === "disabled" || isUserBanned(row.banned, row.ban_expires, now)) {
      continue;
    }
    if (row.person_id !== null) {
      adminPersonIds.add(row.person_id);
    }
    for (const email of [row.auth_email, row.person_email]) {
      const normalized = email ? normalizeEmail(email) : "";
      if (normalized) {
        adminEmails.add(normalized);
      }
    }
  }
  if (adminRows.length === 0 && options?.bootstrapAdmin) {
    const bootstrap = normalizeEmail(options.bootstrapAdmin);
    if (bootstrap.length > 0) {
      adminEmails.add(bootstrap);
    }
  }
  return { adminPersonIds, adminEmails };
}

export async function observeAccountStateDrift(
  trx: Transaction<DB>,
  input: {
    readonly systemId: string;
    readonly accountDirectory?: "external" | "derived";
    readonly snapshotAt?: Date;
    readonly now: Date;
    readonly protectedAccounts?: readonly string[];
    readonly membershipProtectedAccounts?: readonly string[];
    readonly excludedAccounts?: readonly string[];
  },
): Promise<ObservedAccountStates> {
  if (input.accountDirectory === "derived") {
    return { observations: new Map(), inFlightAccountIds: new Set() };
  }

  const [snapshotRows, accountRows, inFlightPersonIds, activeAdmins] = await Promise.all([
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
        "person.status as person_status",
        "person.email as person_email",
      ])
      .where("external_account.system_id", "=", input.systemId)
      .execute(),
    loadInFlightAccountPersonIds(trx, {
      systemId: input.systemId,
      operations: ["enable_account", "disable_account"],
      snapshotAt: input.snapshotAt,
    }),
    loadActiveAdminProtection(trx, input.now),
  ]);

  const snapshotByExternalId = new Map(snapshotRows.map((row) => [row.external_id, row.attrs]));
  const protectedSet = normalizeAccountIdentifiers([
    ...(input.protectedAccounts ?? []),
    ...(input.membershipProtectedAccounts ?? []),
  ]);
  const excludedSet = normalizeAccountIdentifiers(input.excludedAccounts ?? []);

  const observations = new Map<string, AccountStateObservation>();
  const inFlightAccountIds = new Set<string>();

  for (const account of accountRows) {
    if (account.person_id === null || account.person_status === null) {
      continue;
    }
    if (inFlightPersonIds.has(account.person_id)) {
      inFlightAccountIds.add(account.id);
      continue;
    }

    const attrs = snapshotByExternalId.get(account.external_id);
    const actualEnabled = readBoolean(attrs, "enabled");
    if (actualEnabled === undefined) {
      continue;
    }
    if (readBoolean(attrs, "bot") === true || readBoolean(attrs, "tokenAccount") === true) {
      continue;
    }

    const snapshotEmail = readEmail(attrs);
    const personEmail = account.person_email?.trim() || undefined;
    if (
      activeAdmins.adminPersonIds.has(account.person_id) ||
      matchesAccountIdentifierSet(account, snapshotEmail, activeAdmins.adminEmails) ||
      matchesAccountIdentifierSet(account, personEmail, activeAdmins.adminEmails) ||
      matchesAccountIdentifierSet(account, snapshotEmail, protectedSet) ||
      matchesAccountIdentifierSet(account, personEmail, protectedSet) ||
      matchesAccountIdentifierSet(account, undefined, excludedSet)
    ) {
      continue;
    }

    const expectedEnabled = account.person_status !== "disabled";
    if (actualEnabled !== expectedEnabled) {
      observations.set(account.id, {
        details: {
          accountState: {
            actualEnabled,
            expectedEnabled,
          },
        },
      });
    }
  }

  return { observations, inFlightAccountIds };
}
