import type {
  PeopleDuplicatesResponse,
  PersonDirectoryItem,
  PersonDuplicateReason,
} from "@dopusk/contract";
import type { DopuskDatabase } from "@dopusk/db";
import { sql } from "kysely";
import type { Actor } from "../actor";
import { normalizeEmail, requireAdmin } from "../auth";
import { toPersonDirectoryItem } from "./read";

const MAX_DUPLICATE_SUGGESTIONS = 200;

interface PairEntry {
  readonly leftId: number;
  readonly rightId: number;
  sharedEmail: boolean;
  sameFullName: boolean;
  readonly matchedEmails: Set<string>;
}

function normalizeFullName(value: string): string {
  return value.normalize("NFC").trim().replaceAll(/\s+/g, " ").toLowerCase().normalize("NFC");
}

function addToBucket(buckets: Map<string, Set<number>>, key: string, personId: number): void {
  if (key.length === 0) {
    return;
  }
  let set = buckets.get(key);
  if (!set) {
    set = new Set();
    buckets.set(key, set);
  }
  set.add(personId);
}

function addNormalizedEmail(
  buckets: Map<string, Set<number>>,
  raw: string | null,
  personId: number,
): void {
  if (raw === null) {
    return;
  }
  addToBucket(buckets, normalizeEmail(raw), personId);
}

export async function listDuplicatePersonSuggestions(
  db: DopuskDatabase,
  actor: Actor | null,
): Promise<PeopleDuplicatesResponse> {
  requireAdmin(actor);

  const [people, accountEmails] = await Promise.all([
    db
      .selectFrom("person")
      .select([
        "person.id",
        "person.login",
        "person.full_name",
        "person.kind",
        "person.status",
        "person.title",
        "person.team",
        "person.email",
      ])
      .where("person.merged_into", "is", null)
      .where("person.kind", "<>", "service")
      .orderBy("person.id", "asc")
      .execute(),
    db
      .selectFrom("external_account")
      .innerJoin("person", "person.id", "external_account.person_id")
      .leftJoin("external_object", (join) =>
        join
          .onRef("external_object.system_id", "=", "external_account.system_id")
          .on("external_object.kind", "=", "account")
          .on("external_object.parent_external_id", "=", "")
          .onRef("external_object.external_id", "=", "external_account.external_id"),
      )
      .select([
        "external_account.person_id",
        "external_account.synced_email",
        sql<
          string | null
        >`case when jsonb_typeof(${sql.ref("external_object.attrs")} -> 'email') = 'string' then ${sql.ref("external_object.attrs")} ->> 'email' else null end`.as(
          "snapshot_email",
        ),
      ])
      .where("external_account.person_id", "is not", null)
      .where("person.merged_into", "is", null)
      .where("person.kind", "<>", "service")
      .where((eb) =>
        eb.or([
          eb("external_account.synced_email", "is not", null),
          sql<boolean>`jsonb_typeof(${sql.ref("external_object.attrs")} -> 'email') = 'string'`,
        ]),
      )
      .execute(),
  ]);

  if (people.length < 2) {
    return { items: [] };
  }

  const peopleById = new Map<number, PersonDirectoryItem>();
  const fullNameById = new Map<number, string>();
  const emailBuckets = new Map<string, Set<number>>();
  const nameBuckets = new Map<string, Set<number>>();

  for (const row of people) {
    const id = Number(row.id);
    peopleById.set(id, toPersonDirectoryItem(row, true));
    addNormalizedEmail(emailBuckets, row.email, id);
    const normalizedName = normalizeFullName(row.full_name);
    if (normalizedName.length > 0) {
      fullNameById.set(id, normalizedName);
      addToBucket(nameBuckets, normalizedName, id);
    }
  }

  for (const row of accountEmails) {
    if (row.person_id === null) {
      continue;
    }
    const personId = Number(row.person_id);
    if (!peopleById.has(personId)) {
      continue;
    }
    addNormalizedEmail(emailBuckets, row.synced_email, personId);
    addNormalizedEmail(emailBuckets, row.snapshot_email, personId);
  }

  const pairs = new Map<string, PairEntry>();
  const getOrCreatePair = (leftId: number, rightId: number): PairEntry => {
    const key = `${leftId}:${rightId}`;
    let entry = pairs.get(key);
    if (!entry) {
      entry = {
        leftId,
        rightId,
        sharedEmail: false,
        sameFullName: false,
        matchedEmails: new Set(),
      };
      pairs.set(key, entry);
    }
    return entry;
  };

  for (const [email, ids] of emailBuckets) {
    if (ids.size < 2) {
      continue;
    }
    const sorted = [...ids].sort((a, b) => a - b);
    let addedInBucket = 0;
    for (let i = 0; i < sorted.length; i += 1) {
      const leftId = sorted[i];
      if (leftId === undefined) continue;
      for (let j = i + 1; j < sorted.length; j += 1) {
        const rightId = sorted[j];
        if (rightId === undefined) continue;
        const key = `${leftId}:${rightId}`;
        const existing = pairs.get(key);
        if (existing) {
          existing.sharedEmail = true;
          existing.matchedEmails.add(email);
          continue;
        }
        if (addedInBucket >= MAX_DUPLICATE_SUGGESTIONS) {
          break;
        }
        const entry = getOrCreatePair(leftId, rightId);
        entry.sharedEmail = true;
        entry.matchedEmails.add(email);
        addedInBucket += 1;
      }
      if (addedInBucket >= MAX_DUPLICATE_SUGGESTIONS) {
        break;
      }
    }
  }

  // Ensure every shared-email pair also records a full-name match before name bucket capping.
  for (const entry of pairs.values()) {
    const leftName = fullNameById.get(entry.leftId);
    if (leftName !== undefined && leftName === fullNameById.get(entry.rightId)) {
      entry.sameFullName = true;
    }
  }

  for (const ids of nameBuckets.values()) {
    if (ids.size < 2) {
      continue;
    }
    const sorted = [...ids].sort((a, b) => a - b);
    let addedInBucket = 0;
    for (let i = 0; i < sorted.length; i += 1) {
      const leftId = sorted[i];
      if (leftId === undefined) continue;
      for (let j = i + 1; j < sorted.length; j += 1) {
        const rightId = sorted[j];
        if (rightId === undefined) continue;
        const key = `${leftId}:${rightId}`;
        const existing = pairs.get(key);
        if (existing) {
          existing.sameFullName = true;
          continue;
        }
        if (addedInBucket >= MAX_DUPLICATE_SUGGESTIONS) {
          break;
        }
        const entry = getOrCreatePair(leftId, rightId);
        entry.sameFullName = true;
        addedInBucket += 1;
      }
      if (addedInBucket >= MAX_DUPLICATE_SUGGESTIONS) {
        break;
      }
    }
  }

  const sortedPairs = [...pairs.values()].sort((a, b) => {
    const emailDiff = Number(b.sharedEmail) - Number(a.sharedEmail);
    if (emailDiff !== 0) return emailDiff;
    const nameDiff = Number(b.sameFullName) - Number(a.sameFullName);
    if (nameDiff !== 0) return nameDiff;
    if (a.leftId !== b.leftId) return a.leftId - b.leftId;
    return a.rightId - b.rightId;
  });

  const items = sortedPairs.slice(0, MAX_DUPLICATE_SUGGESTIONS).flatMap((entry) => {
    const leftPerson = peopleById.get(entry.leftId);
    const rightPerson = peopleById.get(entry.rightId);
    if (!leftPerson || !rightPerson) {
      return [];
    }
    const reasons: PersonDuplicateReason[] = [
      ...(entry.sharedEmail ? (["shared_email"] as const) : []),
      ...(entry.sameFullName ? (["same_full_name"] as const) : []),
    ];
    return [
      {
        leftPerson,
        rightPerson,
        reasons,
        matchedEmails: [...entry.matchedEmails].sort(),
      },
    ];
  });

  return { items };
}
