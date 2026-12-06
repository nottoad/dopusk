import type { ExternalMember, ExternalObject } from "@dopusk/connector-kit";
import type { DB, DopuskDatabase } from "@dopusk/db";
import { sql, type Transaction } from "kysely";
import { type AuditLogger, discardTransactionAuditLogs, flushTransactionAuditLogs } from "../audit";
import type { Clock } from "../clock";
import { AppError } from "../errors";
import { composeFullName, type PersonNameFormat, syncPersonProfiles } from "../people/sync";

export interface ApplySystemSnapshotInput {
  systemId: string | number;
  systemCode: string;
  identitySystemCode: string;
  objects: readonly ExternalObject[];
  membersByGroup: ReadonlyMap<string, readonly ExternalMember[]>;
  // How the identity system writes a full name into first and last name; defaults to "lastFirst".
  nameFormat?: PersonNameFormat;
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

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizedEmail(value: unknown): string | null {
  const str = nonEmptyString(value);
  return str !== null ? str.toLowerCase() : null;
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
    .select(["id", sql<string>`lower(email)`.as("normalized_email")])
    .where("email", "is not", null)
    .where(sql<boolean>`lower(email) IN (${sql.join(emails.map((email) => sql`${email}`))})`)
    .execute();

  for (const row of rows) {
    const list = map.get(row.normalized_email) ?? [];
    list.push(row.id);
    map.set(row.normalized_email, list);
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
  clock: Clock;
  correlationId: string;
  secretValues?: readonly string[];
}

async function reconcileSnapshotAccounts(
  trx: Transaction<DB>,
  ctx: ReconcileAccountsContext,
  accountObjects: readonly ExternalObject[],
): Promise<ReconcileAccountsResult> {
  const { systemId, identitySystemCode, isIdentitySystem } = ctx;
  if (accountObjects.length === 0) {
    return { accountsCreated: 0, accountsLinked: 0, peopleUpdated: 0, peopleEmailConflicts: 0 };
  }

  const parsed = accountObjects.map((obj) =>
    parseAccountSnapshot(obj, isIdentitySystem, ctx.nameFormat),
  );
  const existingRows = await trx
    .selectFrom("external_account")
    .select(["id", "external_id", "login", "person_id"])
    .where("system_id", "=", systemId)
    .orderBy("id")
    .forUpdate()
    .execute();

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

  const subToPersonId = await resolveSubToPersonMap(trx, identitySystemCode, subsToResolve);
  const resolvedPersonByExternalId = new Map<string, string | null>();
  let accountsCreated = 0;
  let accountsLinked = 0;

  // Pass 1: preserve existing links and resolve new links by identity system sub first.
  const pass2Accounts: ParsedAccountSnapshot[] = [];
  for (const acc of parsed) {
    const existing = existingByExternalId.get(acc.externalId);
    if (existing && existing.person_id !== null) {
      resolvedPersonByExternalId.set(acc.externalId, existing.person_id);
      if (acc.login !== null && acc.login !== existing.login) {
        await trx
          .updateTable("external_account")
          .set({ login: acc.login })
          .where("id", "=", existing.id)
          .execute();
      }
      continue;
    }

    const bySub = acc.sub !== null ? subToPersonId.get(acc.sub) : undefined;
    if (bySub !== undefined && !linkedPersonIdsInSystem.has(bySub)) {
      linkedPersonIdsInSystem.add(bySub);
      resolvedPersonByExternalId.set(acc.externalId, bySub);
      accountsLinked += 1;
      if (existing) {
        await trx
          .updateTable("external_account")
          .set({
            person_id: bySub,
            ...(acc.login !== null ? { login: acc.login } : {}),
          })
          .where("id", "=", existing.id)
          .execute();
      } else {
        await trx
          .insertInto("external_account")
          .values({
            system_id: systemId,
            external_id: acc.externalId,
            login: acc.login,
            person_id: bySub,
            created_by_dopusk: false,
          })
          .execute();
        accountsCreated += 1;
      }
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
    const existing = existingByExternalId.get(acc.externalId);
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
    if (existing) {
      if (targetPersonId !== null || (acc.login !== null && acc.login !== existing.login)) {
        await trx
          .updateTable("external_account")
          .set({
            ...(targetPersonId !== null ? { person_id: targetPersonId } : {}),
            ...(acc.login !== null ? { login: acc.login } : {}),
          })
          .where("id", "=", existing.id)
          .execute();
      }
      if (targetPersonId !== null) {
        accountsLinked += 1;
      }
    } else {
      await trx
        .insertInto("external_account")
        .values({
          system_id: systemId,
          external_id: acc.externalId,
          login: acc.login,
          person_id: targetPersonId,
          created_by_dopusk: false,
        })
        .execute();
      accountsCreated += 1;
      if (targetPersonId !== null) {
        accountsLinked += 1;
      }
    }
  }

  let peopleUpdated = 0;
  let peopleEmailConflicts = 0;
  if (isIdentitySystem) {
    const syncItems = parsed.flatMap((acc) => {
      const personId = resolvedPersonByExternalId.get(acc.externalId);
      return personId
        ? [
            {
              personId,
              systemCode: ctx.systemCode,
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
    const synced = await syncPersonProfiles(trx, syncItems, {
      clock: ctx.clock,
      correlationId: ctx.correlationId,
      secretValues: ctx.secretValues,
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
  const snapshotAt = input.clock.now();
  const isIdentitySystem = input.systemCode === input.identitySystemCode;
  const { rows, accountObjects, counts } = buildSnapshotRows(input.objects, input.membersByGroup);
  const accountsContext: ReconcileAccountsContext = {
    systemId,
    systemCode: input.systemCode,
    identitySystemCode: input.identitySystemCode,
    isIdentitySystem,
    nameFormat: input.nameFormat ?? "lastFirst",
    clock: input.clock,
    correlationId: crypto.randomUUID(),
    secretValues: input.secretValues,
  };

  let committedTrx: Transaction<DB> | undefined;
  let accountStats: ReconcileAccountsResult;
  try {
    accountStats = await db.transaction().execute(async (trx) => {
      committedTrx = trx;
      const system = await trx
        .selectFrom("target_system")
        .select(["id"])
        .where("id", "=", systemId)
        .forUpdate()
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

      return reconcileSnapshotAccounts(trx, accountsContext, accountObjects);
    });
  } catch (error) {
    if (committedTrx) {
      discardTransactionAuditLogs(committedTrx);
    }
    throw error;
  }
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
