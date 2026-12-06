import type { DB } from "@dopusk/db";
import { sql, type Transaction } from "kysely";
import type { Actor } from "../actor";
import { AUDIT_ACTION, AUDIT_OBJECT_TYPE, audit } from "../audit";
import type { Clock } from "../clock";

export type PersonNameFormat = "lastFirst" | "firstLast";

export const PERSON_PROFILE_SYNC_SOURCE = "identity_account";

const SYSTEM_ACTOR: Actor = { kind: "system", login: "system" };

export interface IdentityProfile {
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
}

export interface ProfileSyncResult {
  updated: number;
  emailConflicts: number;
}

type ProfileField = "email" | "fullName" | "title" | "team";

function trimmedOrNull(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

// Inverse of the Keycloak connector's name split, so a name written from the account reads back
// the same way the connector would write it.
export function composeFullName(
  firstName: unknown,
  lastName: unknown,
  format: PersonNameFormat,
): string | null {
  const first = trimmedOrNull(firstName);
  const last = trimmedOrNull(lastName);
  const parts = format === "firstLast" ? [first, last] : [last, first];
  const name = parts.filter((part): part is string => part !== null).join(" ");
  return name.length > 0 ? name.replaceAll(/\s+/g, " ") : null;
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
    .where(sql<boolean>`lower(email) = ${email}`)
    .where("kind", "in", ["employee", "guest"])
    .limit(1)
    .executeTakeFirst();
  return row !== undefined;
}

// Brings people's profile in line with their identity provider account, inside the caller's
// transaction. Written fields: email and full name follow the account; title and team only fill
// an empty value. Disabled people are not touched. A confirmed address that belongs to another
// person is skipped, never written, so the unique index cannot fail the caller's transaction.
export async function syncPersonProfiles(
  trx: Transaction<DB>,
  items: readonly ProfileSyncItem[],
  options: ProfileSyncOptions,
): Promise<ProfileSyncResult> {
  const result: ProfileSyncResult = { updated: 0, emailConflicts: 0 };
  const byPerson = new Map<string, ProfileSyncItem>();
  for (const item of items) {
    if (!byPerson.has(item.personId)) {
      byPerson.set(item.personId, item);
    }
  }
  if (byPerson.size === 0) {
    return result;
  }

  const persons = await trx
    .selectFrom("person")
    .select(["id", "login", "email", "full_name", "title", "team", "status"])
    .where("id", "in", [...byPerson.keys()])
    .orderBy("id")
    .forUpdate()
    .execute();

  for (const person of persons) {
    const item = byPerson.get(person.id);
    if (!item || person.status === "disabled") {
      continue;
    }
    const { profile } = item;
    const before: Partial<Record<ProfileField, string | null>> = {};
    const after: Partial<Record<ProfileField, string | null>> = {};
    const updates: { email?: string; full_name?: string; title?: string; team?: string } = {};

    if (profile.email !== null && profile.email !== person.email?.toLowerCase()) {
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
    if (profile.title !== null && (person.title === null || person.title.trim() === "")) {
      updates.title = profile.title;
      before.title = person.title;
      after.title = profile.title;
    }
    if (profile.team !== null && (person.team === null || person.team.trim() === "")) {
      updates.team = profile.team;
      before.team = person.team;
      after.team = profile.team;
    }

    if (Object.keys(updates).length === 0) {
      continue;
    }

    await trx.updateTable("person").set(updates).where("id", "=", person.id).execute();

    await audit(
      trx,
      SYSTEM_ACTOR,
      {
        action: AUDIT_ACTION.PERSON_UPDATED,
        objectType: AUDIT_OBJECT_TYPE.PERSON,
        objectId: Number(person.id),
        details: {
          login: person.login,
          source: PERSON_PROFILE_SYNC_SOURCE,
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
