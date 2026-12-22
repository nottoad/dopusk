import { normalizeEmail } from "@dopusk/config";
import type { ExternalMember, ExternalObject } from "@dopusk/connector-kit";
import type { DB, DopuskDatabase } from "@dopusk/db";
import { sql, type Transaction } from "kysely";
import { type AuditLogger, discardTransactionAuditLogs, flushTransactionAuditLogs } from "../audit";
import type { Clock } from "../clock";
import { AppError } from "../errors";
import { clearPasswordAccountInstance } from "../external-accounts/set-person";
import { hasActiveTargetClaim, lockExternalAccountTarget } from "../external-accounts/target-claim";
import {
  composeFullName,
  type LockedSyncPerson,
  lockSyncPeople,
  type PersonNameFormat,
  type ProfileSyncItem,
  syncPersonProfiles,
} from "../people/sync";

// How an account of a system names an identity system account: by its external id or by its login.
export type IdentityAccountField = "externalId" | "login";

export interface ApplySystemSnapshotInput {
  systemId: string | number;
  systemCode: string;
  identitySystemCode: string;
  objects: readonly ExternalObject[];
  membersByGroup: ReadonlyMap<string, readonly ExternalMember[]>;
  // How the identity system writes a full name into first and last name; defaults to "lastFirst".
  nameFormat?: PersonNameFormat;
  // Field of the identity system account that account extern_uid values carry; defaults to "externalId".
  identityAccountField?: IdentityAccountField;
  // Timestamp captured before reading from the target system; defaults to clock.now().
  observedAt?: Date;
  clock: Clock;
  logger?: AuditLogger;
  secretValues?: readonly string[];
}

interface SnapshotApplyCounts {
  groups: number;
  roles: number;
  accounts: number;
  memberships: number;
  accountsCreated: number;
  accountsLinked: number;
  peopleUpdated: number;
  peopleEmailConflicts: number;
}

export interface ApplySystemSnapshotResult {
  snapshotAt: Date;
  counts: SnapshotApplyCounts;
}

export interface SaveSystemFaviconInput {
  systemId: string | number;
  icon: Uint8Array;
  iconType: "image/png" | "image/x-icon";
  iconAt: Date;
}

interface SnapshotRowInput {
  kind: "group" | "role" | "account" | "membership";
  external_id: string;
  parent_external_id: string;
  name: string | null;
  attrs: string;
}

interface ParsedAccountSnapshot {
  externalId: string;
  login: string | null;
  email: string | null;
  sub: string | null;
  fullName: string | null;
  title: string | null;
  team: string | null;
}

const INSERT_BATCH_SIZE = 500;
const MAX_FAVICON_BYTES = 65_536;
const MAX_SNAPSHOT_LOCK_ATTEMPTS = 10;

class RetrySnapshotWithPeopleError extends Error {
  readonly personIds: readonly string[];

  constructor(personIds: readonly string[]) {
    super("Retry snapshot after pre-locking discovered people");
    this.personIds = personIds;
  }
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizedEmail(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const normalized = normalizeEmail(value);
  return normalized.length > 0 ? normalized : null;
}

function parseAccountSnapshot(
  obj: ExternalObject,
  isIdentitySystem: boolean,
  nameFormat: PersonNameFormat,
): ParsedAccountSnapshot {
  const attrs = obj.attrs;
  const login = nonEmptyString(attrs.login) ?? nonEmptyString(obj.name);
  const rawEmail = normalizedEmail(attrs.email);
  // Sign-in system accounts may link by email only when the IdP marks the address verified.
  const external = attrs.external === true;
  const email = external || (isIdentitySystem && attrs.emailVerified !== true) ? null : rawEmail;
  const sub = external
    ? null
    : isIdentitySystem
      ? obj.externalId
      : (nonEmptyString(attrs.externUid) ?? nonEmptyString(attrs.sub));
  const fullName =
    isIdentitySystem && !external
      ? composeFullName(attrs.firstName, attrs.lastName, nameFormat)
      : null;
  const title = isIdentitySystem ? nonEmptyString(attrs.title) : null;
  const team = isIdentitySystem ? nonEmptyString(obj.attrs.team) : null;

  return {
    externalId: obj.externalId,
    login,
    email,
    sub,
    fullName,
    title,
    team,
  };
}

function roleParentExternalId(obj: ExternalObject): string {
  if (obj.kind !== "role" || obj.attrs.scope !== "client") {
    return "";
  }
  return nonEmptyString(obj.attrs.client) ?? "";
}

function buildSnapshotRows(
  objects: readonly ExternalObject[],
  membersByGroup: ReadonlyMap<string, readonly ExternalMember[]>,
): {
  rows: SnapshotRowInput[];
  accountObjects: ExternalObject[];
  counts: Pick<SnapshotApplyCounts, "groups" | "roles" | "accounts" | "memberships">;
} {
  const deduped = new Map<string, SnapshotRowInput>();
  const dedupedAccounts = new Map<string, ExternalObject>();

  for (const obj of objects) {
    const key = `${obj.kind}\0\0${obj.externalId}`;
    deduped.set(key, {
      kind: obj.kind,
      external_id: obj.externalId,
      parent_external_id: roleParentExternalId(obj),
      name: obj.name,
      attrs: JSON.stringify(obj.attrs ?? {}),
    });
    if (obj.kind === "account") {
      dedupedAccounts.set(obj.externalId, obj);
    }
  }

  for (const [groupExternalId, members] of membersByGroup) {
    for (const member of members) {
      const key = `membership\0${groupExternalId}\0${member.account.externalId}`;
      deduped.set(key, {
        kind: "membership",
        external_id: member.account.externalId,
        parent_external_id: groupExternalId,
        name: nonEmptyString(member.account.login),
        attrs: JSON.stringify(member.attrs ?? {}),
      });
    }
  }

  let groups = 0;
  let roles = 0;
  let accounts = 0;
  let memberships = 0;
  for (const row of deduped.values()) {
    switch (row.kind) {
      case "group":
        groups += 1;
        break;
      case "role":
        roles += 1;
        break;
      case "account":
        accounts += 1;
        break;
      case "membership":
        memberships += 1;
        break;
    }
  }

  return {
    rows: [...deduped.values()],
    accountObjects: [...dedupedAccounts.values()],
    counts: { groups, roles, accounts, memberships },
  };
}

async function resolveSubToPersonMap(
  trx: Transaction<DB>,
  identitySystemCode: string,
  subs: readonly string[],
): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  if (subs.length === 0) {
    return map;
  }

  const identityExtRows = await trx
    .selectFrom("external_account")
    .innerJoin("target_system", "target_system.id", "external_account.system_id")
    .select(["external_account.external_id", "external_account.person_id"])
    .where("target_system.code", "=", identitySystemCode)
    .where("external_account.external_id", "in", [...subs])
    .where("external_account.person_id", "is not", null)
    .execute();

  for (const row of identityExtRows) {
    if (row.person_id !== null) {
      map.set(row.external_id, row.person_id);
    }
  }

  const remainingSubs = subs.filter((sub) => !map.has(sub));
  if (remainingSubs.length === 0) {
    return map;
  }

  const authRows = await trx
    .selectFrom("auth_account")
    .innerJoin("auth_user", "auth_user.id", "auth_account.user_id")
    .select(["auth_account.account_id", "auth_user.person_id"])
    .where("auth_account.account_id", "in", remainingSubs)
    .where("auth_user.person_id", "is not", null)
    .execute();

  const authCandidates = new Map<string, Set<string>>();
  for (const row of authRows) {
    if (row.person_id === null) continue;
    const set = authCandidates.get(row.account_id) ?? new Set<string>();
    set.add(row.person_id);
    authCandidates.set(row.account_id, set);
  }

  for (const [sub, personIds] of authCandidates) {
    if (personIds.size === 1) {
      const only = personIds.values().next().value;
      if (only !== undefined) {
        map.set(sub, only);
      }
    }
  }

  return map;
}

function normalizeIdentityLogin(login: string): string {
  return login.trim().toLowerCase();
}

// Match only a single active (disabled_at is null) identity account whose normalized login is
// unique across all active identity accounts in that system (including unlinked ones).
async function resolveLoginToPersonMap(
  trx: Transaction<DB>,
  identitySystemCode: string,
  logins: readonly string[],
): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  const normalizedLogins = [
    ...new Set(logins.map(normalizeIdentityLogin).filter((login) => login.length > 0)),
  ];
  if (normalizedLogins.length === 0) {
    return map;
  }

  const normalizedLoginExpr = sql<string>`lower(btrim(${sql.ref("external_account.login")}) collate "und-x-icu")`;
  const rows = await trx
    .selectFrom("external_account")
    .innerJoin("target_system", "target_system.id", "external_account.system_id")
    .leftJoin("person", "person.id", "external_account.person_id")
    .select([
      normalizedLoginExpr.as("normalized_login"),
      "external_account.person_id",
      "person.status as person_status",
    ])
    .where("target_system.code", "=", identitySystemCode)
    .where("external_account.disabled_at", "is", null)
    .where("external_account.login", "is not", null)
    .where(normalizedLoginExpr, "in", normalizedLogins)
    .execute();

  const rowsByLogin = new Map<
    string,
    Array<{ person_id: string | null; person_status: string | null }>
  >();
  for (const row of rows) {
    const matches = rowsByLogin.get(row.normalized_login) ?? [];
    matches.push({ person_id: row.person_id, person_status: row.person_status });
    rowsByLogin.set(row.normalized_login, matches);
  }
  for (const [login, matches] of rowsByLogin) {
    if (matches.length !== 1) continue;
    const only = matches[0];
    if (only && only.person_id !== null && only.person_status === "active") {
      map.set(login, only.person_id);
    }
  }

  return map;
}

async function resolveEmailToPersonsMap(
  trx: Transaction<DB>,
  emails: readonly string[],
): Promise<Map<string, string[]>> {
  const map = new Map<string, string[]>();
  if (emails.length === 0) {
    return map;
  }

  const rows = await trx
    .selectFrom("person")
    .select(["id", "email"])
    .where("email", "is not", null)
    .where("email", "in", [...emails])
    .execute();

  for (const row of rows) {
    if (row.email === null) continue;
    const list = map.get(row.email) ?? [];
    list.push(row.id);
    map.set(row.email, list);
  }

  return map;
}

interface ReconcileAccountsResult {
  accountsCreated: number;
  accountsLinked: number;
  peopleUpdated: number;
  peopleEmailConflicts: number;
}

interface ReconcileAccountsContext {
  systemId: string;
  systemCode: string;
  identitySystemCode: string;
  isIdentitySystem: boolean;
  nameFormat: PersonNameFormat;
  identityAccountField: IdentityAccountField;
  clock: Clock;
  correlationId: string;
  secretValues?: readonly string[];
}

interface ExistingExternalAccountRow {
  id: string;
  external_id: string;
  login: string | null;
  person_id: string | null;
}

async function readExistingAccounts(
  trx: Transaction<DB>,
  systemId: string,
  lock: boolean,
): Promise<ExistingExternalAccountRow[]> {
  const query = trx
    .selectFrom("external_account")
    .select(["id", "external_id", "login", "person_id"])
    .where("system_id", "=", systemId)
    .orderBy("id");
  return (lock ? query.forUpdate() : query).execute();
}

async function resolveAccountTargets(
  trx: Transaction<DB>,
  identitySystemCode: string,
  identityAccountField: IdentityAccountField,
  parsed: readonly ParsedAccountSnapshot[],
  existingRows: readonly ExistingExternalAccountRow[],
): Promise<{
  existingByExternalId: Map<string, ExistingExternalAccountRow>;
  resolvedPersonByExternalId: Map<string, string | null>;
}> {
  const existingByExternalId = new Map(existingRows.map((row) => [row.external_id, row]));
  const linkedPersonIdsInSystem = new Set<string>();
  for (const row of existingRows) {
    if (row.person_id !== null) {
      linkedPersonIdsInSystem.add(row.person_id);
    }
  }

  const subsToResolve = [
    ...new Set(
      parsed
        .filter((acc) => {
          const existing = existingByExternalId.get(acc.externalId);
          return (!existing || existing.person_id === null) && acc.sub !== null;
        })
        .map((acc) => acc.sub)
        .filter((sub): sub is string => sub !== null),
    ),
  ];

  const subToPersonId =
    identityAccountField === "login"
      ? await resolveLoginToPersonMap(trx, identitySystemCode, subsToResolve)
      : await resolveSubToPersonMap(trx, identitySystemCode, subsToResolve);
  const resolvedPersonByExternalId = new Map<string, string | null>();

  // Pass 1: preserve existing links and resolve new links by the identity system account first.
  const pass2Accounts: ParsedAccountSnapshot[] = [];
  for (const acc of parsed) {
    const existing = existingByExternalId.get(acc.externalId);
    if (existing && existing.person_id !== null) {
      resolvedPersonByExternalId.set(acc.externalId, existing.person_id);
      continue;
    }

    const lookupKey =
      acc.sub === null
        ? null
        : identityAccountField === "login"
          ? normalizeIdentityLogin(acc.sub)
          : acc.sub;
    const bySub = lookupKey !== null ? subToPersonId.get(lookupKey) : undefined;
    if (bySub !== undefined && !linkedPersonIdsInSystem.has(bySub)) {
      linkedPersonIdsInSystem.add(bySub);
      resolvedPersonByExternalId.set(acc.externalId, bySub);
      continue;
    }

    pass2Accounts.push(acc);
  }

  // Pass 2: resolve remaining unlinked accounts by unique email (never by login).
  const emailsToResolve = [
    ...new Set(
      pass2Accounts.map((acc) => acc.email).filter((email): email is string => email !== null),
    ),
  ];
  const emailCountInPass2 = new Map<string, number>();
  for (const acc of pass2Accounts) {
    if (acc.email !== null) {
      emailCountInPass2.set(acc.email, (emailCountInPass2.get(acc.email) ?? 0) + 1);
    }
  }
  const emailToPersons = await resolveEmailToPersonsMap(trx, emailsToResolve);

  for (const acc of pass2Accounts) {
    let targetPersonId: string | null = null;
    if (acc.email !== null && emailCountInPass2.get(acc.email) === 1) {
      const matches = emailToPersons.get(acc.email);
      if (matches && matches.length === 1) {
        const candidate = matches[0];
        if (candidate !== undefined && !linkedPersonIdsInSystem.has(candidate)) {
          targetPersonId = candidate;
          linkedPersonIdsInSystem.add(candidate);
        }
      }
    }
    resolvedPersonByExternalId.set(acc.externalId, targetPersonId);
  }

  return { existingByExternalId, resolvedPersonByExternalId };
}

// A grant synchronization relies on the owner it checked, so this snapshot gives no person to an
// account such a call may be reaching: the synchronization or a later snapshot links it. The locks
// come after every person and account row lock, in the order of the IDs, and no task row is locked
// under them.
async function skipClaimedAccounts(
  trx: Transaction<DB>,
  systemId: string,
  clock: Clock,
  existingByExternalId: ReadonlyMap<string, ExistingExternalAccountRow>,
  resolvedPersonByExternalId: Map<string, string | null>,
): Promise<void> {
  const linking = [...resolvedPersonByExternalId]
    .filter(([id, personId]) => personId !== null && !existingByExternalId.get(id)?.person_id)
    .map(([id]) => id)
    .sort();
  for (const externalId of linking) {
    await lockExternalAccountTarget(trx, systemId, externalId);
    if (await hasActiveTargetClaim(trx, systemId, externalId, clock.now())) {
      resolvedPersonByExternalId.set(externalId, null);
    }
  }
}

function buildProfileSyncItems(
  parsed: readonly ParsedAccountSnapshot[],
  resolvedPersonByExternalId: ReadonlyMap<string, string | null>,
  systemCode: string,
): ProfileSyncItem[] {
  return parsed.flatMap((acc) => {
    const personId = resolvedPersonByExternalId.get(acc.externalId);
    return personId
      ? [
          {
            personId,
            systemCode,
            accountExternalId: acc.externalId,
            profile: {
              email: acc.email,
              fullName: acc.fullName,
              title: acc.title,
              team: acc.team,
            },
          },
        ]
      : [];
  });
}

async function reconcileSnapshotAccounts(
  trx: Transaction<DB>,
  ctx: ReconcileAccountsContext,
  accountObjects: readonly ExternalObject[],
  forceLockPersonIds?: ReadonlySet<string>,
): Promise<ReconcileAccountsResult> {
  const { systemId, identitySystemCode, isIdentitySystem, identityAccountField } = ctx;
  if (accountObjects.length === 0) {
    return { accountsCreated: 0, accountsLinked: 0, peopleUpdated: 0, peopleEmailConflicts: 0 };
  }

  const parsed = accountObjects.map((obj) =>
    parseAccountSnapshot(obj, isIdentitySystem, ctx.nameFormat),
  );

  // Lock all potential people before external_account, in the same order as other writers.
  let lockedPeople: ReadonlyMap<string, LockedSyncPerson> | undefined;
  if (isIdentitySystem) {
    const previewRows = await readExistingAccounts(trx, systemId, false);
    const previewTargets = await resolveAccountTargets(
      trx,
      identitySystemCode,
      identityAccountField,
      parsed,
      previewRows,
    );
    const emails = [...new Set(parsed.map((acc) => acc.email).filter((email) => email !== null))];
    const emailCandidates = await resolveEmailToPersonsMap(trx, emails);
    const candidateIds = new Set(forceLockPersonIds);
    for (const row of previewRows) {
      if (row.person_id !== null) candidateIds.add(row.person_id);
    }
    for (const id of previewTargets.resolvedPersonByExternalId.values()) {
      if (id !== null) candidateIds.add(id);
    }
    for (const ids of emailCandidates.values()) {
      for (const id of ids) candidateIds.add(id);
    }
    lockedPeople = await lockSyncPeople(trx, [...candidateIds]);
  }

  const existingRows = await readExistingAccounts(trx, systemId, true);
  const { existingByExternalId, resolvedPersonByExternalId } = await resolveAccountTargets(
    trx,
    identitySystemCode,
    identityAccountField,
    parsed,
    existingRows,
  );
  await skipClaimedAccounts(
    trx,
    systemId,
    ctx.clock,
    existingByExternalId,
    resolvedPersonByExternalId,
  );

  const finalSyncItems = isIdentitySystem
    ? buildProfileSyncItems(parsed, resolvedPersonByExternalId, ctx.systemCode)
    : [];
  if (isIdentitySystem && lockedPeople !== undefined) {
    const missingIds = new Set<string>();
    for (const row of existingRows) {
      if (row.person_id !== null && !lockedPeople.has(row.person_id)) missingIds.add(row.person_id);
    }
    for (const item of finalSyncItems) {
      if (!lockedPeople.has(item.personId)) missingIds.add(item.personId);
    }
    if (missingIds.size > 0) {
      // Retry in a new transaction to preserve person -> external_account lock order.
      throw new RetrySnapshotWithPeopleError([...missingIds]);
    }
  }

  let accountsCreated = 0;
  let accountsLinked = 0;
  for (const acc of parsed) {
    const existing = existingByExternalId.get(acc.externalId);
    const resolvedPersonId = resolvedPersonByExternalId.get(acc.externalId) ?? null;
    if (existing) {
      const newPersonId = existing.person_id === null ? resolvedPersonId : null;
      const newLogin = acc.login !== null && acc.login !== existing.login ? acc.login : null;
      if (newPersonId !== null || newLogin !== null) {
        await trx
          .updateTable("external_account")
          .set({
            ...(newPersonId !== null ? { person_id: newPersonId } : {}),
            ...(newLogin !== null ? { login: newLogin } : {}),
          })
          .where("id", "=", existing.id)
          .execute();
      }
      if (newPersonId !== null) {
        await clearPasswordAccountInstance(trx, existing.id, ctx.clock.now());
        accountsLinked += 1;
      }
    } else {
      await trx
        .insertInto("external_account")
        .values({
          system_id: systemId,
          external_id: acc.externalId,
          login: acc.login,
          person_id: resolvedPersonId,
          created_by_dopusk: false,
        })
        .execute();
      accountsCreated += 1;
      if (resolvedPersonId !== null) {
        accountsLinked += 1;
      }
    }
  }

  let peopleUpdated = 0;
  let peopleEmailConflicts = 0;
  if (isIdentitySystem) {
    const synced = await syncPersonProfiles(trx, finalSyncItems, {
      clock: ctx.clock,
      correlationId: ctx.correlationId,
      secretValues: ctx.secretValues,
      lockedPeople,
    });
    peopleUpdated = synced.updated;
    peopleEmailConflicts = synced.emailConflicts;
  }

  return { accountsCreated, accountsLinked, peopleUpdated, peopleEmailConflicts };
}

export async function applySystemSnapshot(
  db: DopuskDatabase,
  input: ApplySystemSnapshotInput,
): Promise<ApplySystemSnapshotResult> {
  const systemId = String(input.systemId);
  const snapshotAt = input.observedAt ?? input.clock.now();
  const isIdentitySystem = input.systemCode === input.identitySystemCode;
  const { rows, accountObjects, counts } = buildSnapshotRows(input.objects, input.membersByGroup);
  const accountsContext: ReconcileAccountsContext = {
    systemId,
    systemCode: input.systemCode,
    identitySystemCode: input.identitySystemCode,
    isIdentitySystem,
    nameFormat: input.nameFormat ?? "lastFirst",
    identityAccountField: input.identityAccountField ?? "externalId",
    clock: input.clock,
    correlationId: crypto.randomUUID(),
    secretValues: input.secretValues,
  };

  const forceLockPersonIds = new Set<string>();
  for (let attempt = 1; attempt <= MAX_SNAPSHOT_LOCK_ATTEMPTS; attempt += 1) {
    let committedTrx: Transaction<DB> | undefined;
    try {
      const accountStats = await db.transaction().execute(async (trx) => {
        committedTrx = trx;
        const system = await trx
          .selectFrom("target_system")
          .select(["id"])
          .where("id", "=", systemId)
          .forNoKeyUpdate()
          .executeTakeFirst();

        if (!system) {
          throw new AppError("not_found", `Target system ${systemId} not found`);
        }

        await trx.deleteFrom("external_object").where("system_id", "=", systemId).execute();

        for (let idx = 0; idx < rows.length; idx += INSERT_BATCH_SIZE) {
          const batch = rows.slice(idx, idx + INSERT_BATCH_SIZE);
          await trx
            .insertInto("external_object")
            .values(
              batch.map((row) => ({
                system_id: systemId,
                kind: row.kind,
                external_id: row.external_id,
                parent_external_id: row.parent_external_id,
                name: row.name,
                attrs: row.attrs,
                seen_at: snapshotAt,
              })),
            )
            .execute();
        }

        return reconcileSnapshotAccounts(trx, accountsContext, accountObjects, forceLockPersonIds);
      });
      if (committedTrx) {
        flushTransactionAuditLogs(committedTrx, input.logger);
      }
      return {
        snapshotAt,
        counts: {
          ...counts,
          ...accountStats,
        },
      };
    } catch (error) {
      if (committedTrx) {
        discardTransactionAuditLogs(committedTrx);
      }
      if (error instanceof RetrySnapshotWithPeopleError) {
        if (attempt < MAX_SNAPSHOT_LOCK_ATTEMPTS) {
          for (const id of error.personIds) {
            forceLockPersonIds.add(id);
          }
          continue;
        }
        throw new AppError("conflict", "Snapshot profile sync exceeded lock retry limit");
      }
      throw error;
    }
  }

  throw new AppError("conflict", "Snapshot profile sync exceeded lock retry limit");
}

export async function saveSystemFavicon(
  db: DopuskDatabase,
  input: SaveSystemFaviconInput,
): Promise<void> {
  if (input.icon.byteLength === 0 || input.icon.byteLength > MAX_FAVICON_BYTES) {
    throw new AppError("validation", "System favicon must be between 1 and 65536 bytes", {
      issues: [{ path: "icon", message: "Invalid favicon size" }],
    });
  }

  const updated = await db
    .updateTable("target_system")
    .set({
      icon: Buffer.from(input.icon),
      icon_type: input.iconType,
      icon_at: input.iconAt,
    })
    .where("id", "=", String(input.systemId))
    .returning("id")
    .executeTakeFirst();

  if (!updated) {
    throw new AppError("not_found", `Target system ${String(input.systemId)} not found`);
  }
}
