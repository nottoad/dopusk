import { normalizeEmail } from "@dopusk/config";
import type { ImportMemberCandidate, ImportMemberOrphan, PersonKind } from "@dopusk/contract";
import type { DB, DopuskDatabase, Json } from "@dopusk/db";
import type { Transaction } from "kysely";
import { AppError } from "../errors";
import { clearPasswordAccountInstance } from "../external-accounts/set-person";
import { derivedAccount } from "../grants/derived-account";

type ImportDb = DopuskDatabase | Transaction<DB>;

interface PersonImportRules {
  service: ReadonlySet<string>;
  legacy: ReadonlySet<string>;
  external: ReadonlySet<string>;
}

const EMAIL_OWNER_KINDS: ReadonlySet<string> = new Set(["employee", "guest"]);

function listed(set: ReadonlySet<string>, ...identifiers: Array<string | null>): boolean {
  return identifiers.some((id) => id !== null && set.has(normalizeEmail(id)));
}

export interface PlannedMember {
  externalId: string;
  login: string | null;
  email: string | null;
  linkByEmail: boolean;
  linkByLogin: boolean;
  fullName: string | null;
  title: string | null;
  team: string | null;
  accountId: string | null;
  level: string | null;
  memberAttrs: Json | undefined;
  orphanReason?: ImportMemberOrphan["reason"];
}

export interface AccountRow {
  id: string;
  external_id: string;
  person_id: string | null;
  disabled_at: Date | null;
}

export interface PersonRef {
  id: string;
  login: string;
  kind: string;
  status: string;
  // Read with persons from the database; a person this import creates has no owner.
  ownerId?: string | null;
}

// Persons as seen by one import: updated while linking, so an account met in several
// access items keeps its first person.
export interface PeopleContext {
  byEmail: Map<string, PersonRef[]>;
  byLogin: Map<string, PersonRef>;
  byId: Map<string, PersonRef>;
  accountOwner: Map<string, string | null>;
  withAccount: Set<string>;
  loginOwners: Map<string, ImportMemberCandidate>;
}

function emptyPeople(): PeopleContext {
  return {
    byEmail: new Map(),
    byLogin: new Map(),
    byId: new Map(),
    accountOwner: new Map(),
    withAccount: new Set(),
    loginOwners: new Map(),
  };
}

export async function loadPeopleForMembers(
  db: ImportDb,
  systemId: string,
  members: readonly PlannedMember[],
  accounts: ReadonlyMap<string, AccountRow>,
  withLogins = true,
): Promise<PeopleContext> {
  if (members.length === 0) {
    return emptyPeople();
  }
  const emails = [
    ...new Set(
      members.flatMap((member) =>
        member.linkByEmail && member.email !== null ? [member.email] : [],
      ),
    ),
  ];
  const linkedIds = [
    ...new Set(
      members
        .map((member) => accounts.get(member.externalId)?.person_id ?? null)
        .filter((id): id is string => id !== null),
    ),
  ];
  const accountLogins = [
    ...new Set(
      members.flatMap((member) =>
        member.linkByLogin && member.login !== null ? [member.login] : [],
      ),
    ),
  ];
  const personColumns = ["id", "login", "kind", "email", "status", "owner_id"] as const;
  const [emailOwners, linkedPersons, loginOwners, linkedAccounts, loginRows] = await Promise.all([
    emails.length === 0
      ? []
      : db.selectFrom("person").select(personColumns).where("email", "in", emails).execute(),
    linkedIds.length === 0
      ? []
      : db.selectFrom("person").select(personColumns).where("id", "in", linkedIds).execute(),
    accountLogins.length === 0
      ? []
      : db.selectFrom("person").select(personColumns).where("login", "in", accountLogins).execute(),
    db
      .selectFrom("external_account")
      .select("person_id")
      .where("system_id", "=", systemId)
      .where("person_id", "is not", null)
      .execute(),
    withLogins ? db.selectFrom("person").select(["id", "login", "full_name"]).execute() : [],
  ]);

  const people = emptyPeople();
  for (const row of [...emailOwners, ...linkedPersons]) {
    if (people.byId.has(row.id)) {
      continue;
    }
    const person: PersonRef = {
      id: row.id,
      login: row.login,
      kind: row.kind,
      status: row.status,
      ownerId: row.owner_id,
    };
    people.byId.set(person.id, person);
    if (row.email !== null) {
      const key = normalizeEmail(row.email);
      if (key.length > 0) {
        people.byEmail.set(key, [...(people.byEmail.get(key) ?? []), person]);
      }
    }
  }
  for (const row of loginOwners) {
    const person = people.byId.get(row.id) ?? {
      id: row.id,
      login: row.login,
      kind: row.kind,
      status: row.status,
      ownerId: row.owner_id,
    };
    people.byId.set(person.id, person);
    people.byLogin.set(derivedAccount(person).login, person);
  }
  for (const row of linkedAccounts) {
    if (row.person_id !== null) {
      people.withAccount.add(row.person_id);
    }
  }
  for (const row of loginRows) {
    people.loginOwners.set(row.login, {
      id: Number(row.id),
      login: row.login,
      fullName: row.full_name,
    });
  }
  for (const [externalId, account] of accounts) {
    people.accountOwner.set(externalId, account.person_id);
  }
  return people;
}

export class RetryImportWithPeopleError extends Error {
  readonly personIds: readonly string[];

  constructor(personIds: readonly string[]) {
    super("Retry member import after pre-locking discovered people");
    this.personIds = personIds;
  }
}

// Lock candidates in one ordered batch before accounts; recheck after account locks.
export async function lockImportPeople(
  trx: Transaction<DB>,
  people: PeopleContext,
  forceLockPersonIds: ReadonlySet<string>,
): Promise<Set<string>> {
  const ids = [...new Set([...people.byId.keys(), ...forceLockPersonIds])];
  if (ids.length === 0) return new Set();
  const rows = await trx
    .selectFrom("person")
    .select("id")
    .where("id", "in", ids)
    .orderBy("id")
    .forNoKeyUpdate()
    .execute();
  return new Set(rows.map((row) => row.id));
}

export async function attachAccountToPerson(
  trx: Transaction<DB>,
  systemId: string,
  member: PlannedMember,
  personId: string,
  now: Date,
): Promise<void> {
  if (member.accountId === null) {
    const linked = await trx
      .insertInto("external_account")
      .values({
        system_id: systemId,
        external_id: member.externalId,
        login: member.login,
        person_id: personId,
        created_by_dopusk: false,
      })
      .onConflict((oc) =>
        oc
          .columns(["system_id", "external_id"])
          .doUpdateSet({ person_id: personId })
          .where("external_account.person_id", "is", null),
      )
      .returning("id")
      .executeTakeFirst();
    if (linked) await clearPasswordAccountInstance(trx, linked.id, now);
    return;
  }
  const linked = await trx
    .updateTable("external_account")
    .set({ person_id: personId })
    .where("id", "=", member.accountId)
    .where("person_id", "is", null)
    .returning("id")
    .executeTakeFirst();
  if (linked) await clearPasswordAccountInstance(trx, linked.id, now);
}

export function matchExistingPerson(
  member: PlannedMember,
  people: PeopleContext,
): { kind: "linked" | "email" | "login"; person: PersonRef } | null {
  const linkedId = people.accountOwner.get(member.externalId) ?? null;
  if (linkedId !== null) {
    const linked = people.byId.get(linkedId);
    if (!linked) {
      throw new AppError("internal", `Person ${linkedId} of an account not found`);
    }
    return { kind: "linked", person: linked };
  }

  if (member.linkByLogin) {
    const person = member.login === null ? undefined : people.byLogin.get(member.login);
    return person && person.status !== "disabled" && !people.withAccount.has(person.id)
      ? { kind: "login", person }
      : null;
  }

  if (!member.linkByEmail || member.email === null) {
    return null;
  }
  const matches = people.byEmail.get(member.email) ?? [];
  const single = matches.length === 1 ? matches[0] : undefined;
  if (single && !people.withAccount.has(single.id)) {
    return { kind: "email", person: single };
  }
  return null;
}

// A person for a member nobody matches. `candidate` holds the login the member would take.
export function draftPerson(
  member: PlannedMember,
  email: string,
  rules: PersonImportRules,
  people: PeopleContext,
): { login: string; fullName: string; kind: PersonKind; candidate?: ImportMemberCandidate } {
  const matches = member.linkByEmail ? (people.byEmail.get(email) ?? []) : [];
  const identifiers = [member.login, member.externalId] as const;
  let kind: PersonKind = listed(rules.service, ...identifiers)
    ? "service"
    : listed(rules.legacy, ...identifiers)
      ? "legacy"
      : listed(rules.external, ...identifiers)
        ? "guest"
        : "employee";
  if (EMAIL_OWNER_KINDS.has(kind) && matches.some((person) => EMAIL_OWNER_KINDS.has(person.kind))) {
    kind = "legacy";
  }

  const base = member.login ?? email.split("@")[0] ?? member.externalId;
  let login = base;
  for (let suffix = 2; people.loginOwners.has(login); suffix += 1) {
    login = `${base}-${suffix}`;
  }
  return {
    login,
    fullName: member.fullName ?? base,
    kind,
    candidate: people.loginOwners.get(base),
  };
}

export function registerPerson(
  people: PeopleContext,
  member: PlannedMember,
  person: PersonRef,
  owner: ImportMemberCandidate,
): void {
  people.byId.set(person.id, person);
  if (member.linkByEmail && member.email !== null) {
    people.byEmail.set(member.email, [...(people.byEmail.get(member.email) ?? []), person]);
  }
  people.withAccount.add(person.id);
  people.accountOwner.set(member.externalId, person.id);
  people.loginOwners.set(person.login, owner);
}
