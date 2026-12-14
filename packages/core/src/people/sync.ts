import { normalizeEmail } from "@dopusk/config";
import type { DB } from "@dopusk/db";
import { sql, type Transaction } from "kysely";
import type { Actor } from "../actor";
import { AUDIT_ACTION, AUDIT_OBJECT_TYPE, audit } from "../audit";
import type { Clock } from "../clock";

export type PersonNameFormat = "lastFirst" | "firstLast";

const PERSON_PROFILE_SYNC_SOURCE = "identity_account";
export const PERSON_PROFILE_SIGN_IN_SYNC_SOURCE = "oidc_sign_in";

type PersonProfileSyncSource =
  | typeof PERSON_PROFILE_SYNC_SOURCE
  | typeof PERSON_PROFILE_SIGN_IN_SYNC_SOURCE;

const SYSTEM_ACTOR: Actor = { kind: "system", login: "system" };

interface IdentityProfile {
  // Only an address the identity provider confirmed; unverified or missing stays null.
  readonly email: string | null;
  readonly fullName: string | null;
  readonly title: string | null;
  readonly team: string | null;
}

export interface ProfileSyncItem {
  readonly personId: string;
  readonly systemCode: string;
  readonly accountExternalId: string;
  readonly profile: IdentityProfile;
}

export interface ProfileSyncOptions {
  readonly clock: Clock;
  readonly correlationId?: string;
  readonly secretValues?: readonly string[];
  readonly source?: PersonProfileSyncSource;
  // Pre-locked candidate people (ordered by id) so callers that lock person before external_account
  // avoid acquiring person locks after external_account.
  readonly lockedPeople?: ReadonlyMap<string, LockedSyncPerson>;
}

export interface ProfileSyncResult {
  updated: number;
  emailConflicts: number;
}

const PERSON_SYNC_COLUMNS = [
  "id",
  "login",
  "email",
  "full_name",
  "title",
  "team",
  "status",
  "merged_into",
] as const;

export interface LockedSyncPerson {
  readonly id: string;
  readonly login: string;
  readonly email: string | null;
  readonly full_name: string;
  readonly title: string | null;
  readonly team: string | null;
  readonly status: string;
  readonly merged_into?: string | null;
}

type ProfileField = "email" | "fullName" | "title" | "team";

function normalizeNamePart(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const normalized = value.trim().replaceAll(/\s+/g, " ");
  return normalized.length > 0 ? normalized : null;
}

function canonicalNameKey(value: string): string {
  return value.normalize("NFC").toLowerCase().normalize("NFC");
}

function normalizedEmail(value: string | null): string | null {
  if (value === null) {
    return null;
  }
  const normalized = normalizeEmail(value);
  return normalized.length > 0 ? normalized : null;
}

// Inverse of the Keycloak connector's name split, so a name written from the account reads back
// the same way the connector would write it.
export function composeFullName(
  firstName: unknown,
  lastName: unknown,
  format: PersonNameFormat,
): string | null {
  const first = normalizeNamePart(firstName);
  const last = normalizeNamePart(lastName);
  if (first !== null && last !== null && canonicalNameKey(first) === canonicalNameKey(last)) {
    return first;
  }
  const parts = format === "firstLast" ? [first, last] : [last, first];
  const name = parts.filter((part): part is string => part !== null).join(" ");
  return name.length > 0 ? name : null;
}

function isEmailIndexConflict(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "23505" &&
    "constraint" in error &&
    error.constraint === "person_email_uq"
  );
}

function isBlank(value: string | null): boolean {
  return value === null || value.trim() === "";
}

// Mirrors the unique index person_email_uq, which only covers employees and guests.
async function emailHeldByAnotherPerson(
  trx: Transaction<DB>,
  personId: string,
  email: string,
): Promise<boolean> {
  const row = await trx
    .selectFrom("person")
    .select("id")
    .where("id", "<>", personId)
    .where("email", "is not", null)
    .where("email", "=", email)
    .where("kind", "in", ["employee", "guest"])
    .limit(1)
    .executeTakeFirst();
  return row !== undefined;
}

function normalizeSyncItems(items: readonly ProfileSyncItem[]): Map<string, ProfileSyncItem> {
  const byPerson = new Map<string, ProfileSyncItem>();
  for (const item of items) {
    if (!byPerson.has(item.personId)) {
      byPerson.set(item.personId, {
        ...item,
        profile: {
          ...item.profile,
          email: normalizedEmail(item.profile.email),
        },
      });
    }
  }
  return byPerson;
}

// Locks every candidate in ascending id order, regardless of its current profile.
export async function lockSyncPeople(
  trx: Transaction<DB>,
  personIds: readonly string[],
): Promise<ReadonlyMap<string, LockedSyncPerson>> {
  if (personIds.length === 0) {
    return new Map();
  }
  const locked = await trx
    .selectFrom("person")
    .select(PERSON_SYNC_COLUMNS)
    .where("id", "in", [...new Set(personIds)])
    .orderBy("id")
    .forNoKeyUpdate()
    .execute();
  return new Map(locked.map((person) => [person.id, person]));
}

// Brings people's profile in line with their identity provider account, inside the caller's
// transaction. Written fields: email and full name follow the account; title and team only fill
// an empty value. Disabled people are not touched. A confirmed address that belongs to another
// person is skipped, never written: checked first, and a writer that takes the address after the
// check is caught by the index and rolled back to a savepoint, so the caller's transaction
// survives. Every candidate is locked before checking whether its profile needs a change.
export async function syncPersonProfiles(
  trx: Transaction<DB>,
  items: readonly ProfileSyncItem[],
  options: ProfileSyncOptions,
): Promise<ProfileSyncResult> {
  const result: ProfileSyncResult = { updated: 0, emailConflicts: 0 };
  const byPerson = normalizeSyncItems(items);
  if (byPerson.size === 0) {
    return result;
  }

  // Lock all candidate people before updating any external_account row, keeping person ->
  // external_account lock order across the whole batch.
  const lockedPeople = options.lockedPeople ?? (await lockSyncPeople(trx, [...byPerson.keys()]));
  for (const person of lockedPeople.values()) {
    const item = byPerson.get(person.id);
    if (!item || person.status === "disabled" || (person.merged_into ?? null) !== null) {
      continue;
    }
    const { profile } = item;
    const before: Partial<Record<ProfileField, string | null>> = {};
    const after: Partial<Record<ProfileField, string | null>> = {};
    const updates: { email?: string; full_name?: string; title?: string; team?: string } = {};

    if (profile.email !== null && profile.email !== person.email) {
      // Serialise writers of the same address; the check below then holds until commit.
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`person.email:${profile.email}`}::text, 0))`.execute(
        trx,
      );
      if (await emailHeldByAnotherPerson(trx, person.id, profile.email)) {
        result.emailConflicts += 1;
      } else {
        updates.email = profile.email;
        before.email = person.email;
        after.email = profile.email;
      }
    }
    if (profile.fullName !== null && profile.fullName !== person.full_name) {
      updates.full_name = profile.fullName;
      before.fullName = person.full_name;
      after.fullName = profile.fullName;
    }
    if (profile.title !== null && isBlank(person.title)) {
      updates.title = profile.title;
      before.title = person.title;
      after.title = profile.title;
    }
    if (profile.team !== null && isBlank(person.team)) {
      updates.team = profile.team;
      before.team = person.team;
      after.team = profile.team;
    }

    if (updates.email !== undefined) {
      if (!(await writeWithEmail(trx, person.id, updates))) {
        // Another writer got the address between the check and the write.
        result.emailConflicts += 1;
        delete updates.email;
        delete before.email;
        delete after.email;
        if (Object.keys(updates).length > 0) {
          await trx.updateTable("person").set(updates).where("id", "=", person.id).execute();
        }
      }
    } else if (Object.keys(updates).length > 0) {
      await trx.updateTable("person").set(updates).where("id", "=", person.id).execute();
    }
    if (Object.keys(updates).length === 0) {
      continue;
    }
    if (updates.email !== undefined) {
      // Provenance for the sign-in rule: this account's confirmed address is the person's address.
      await trx
        .updateTable("external_account")
        .set({ synced_email: updates.email })
        .where("external_id", "=", item.accountExternalId)
        .where("system_id", "=", (eb) =>
          eb.selectFrom("target_system").select("id").where("code", "=", item.systemCode),
        )
        .execute();
    }

    await audit(
      trx,
      SYSTEM_ACTOR,
      {
        action: AUDIT_ACTION.PERSON_UPDATED,
        objectType: AUDIT_OBJECT_TYPE.PERSON,
        objectId: Number(person.id),
        details: {
          login: person.login,
          source: options.source ?? PERSON_PROFILE_SYNC_SOURCE,
          systemCode: item.systemCode,
          accountExternalId: item.accountExternalId,
          before,
          after,
        },
      },
      {
        clock: options.clock,
        correlationId: options.correlationId,
        secretValues: options.secretValues,
      },
    );
    result.updated += 1;
  }

  return result;
}

// Writes the update that carries an address under a savepoint. Returns false, with the write
// undone, when the unique index reports that another person holds the address.
async function writeWithEmail(
  trx: Transaction<DB>,
  personId: string,
  updates: { email?: string; full_name?: string; title?: string; team?: string },
): Promise<boolean> {
  await sql`SAVEPOINT person_profile_email`.execute(trx);
  try {
    await trx.updateTable("person").set(updates).where("id", "=", personId).execute();
  } catch (error) {
    if (!isEmailIndexConflict(error)) {
      throw error;
    }
    await sql`ROLLBACK TO SAVEPOINT person_profile_email`.execute(trx);
    await sql`RELEASE SAVEPOINT person_profile_email`.execute(trx);
    return false;
  }
  await sql`RELEASE SAVEPOINT person_profile_email`.execute(trx);
  return true;
}
