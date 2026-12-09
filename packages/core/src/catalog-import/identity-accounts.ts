import { normalizeEmail } from "@dopusk/config";
import type { ImportMemberOrphan } from "@dopusk/contract";
import type { DB, DopuskDatabase } from "@dopusk/db";
import { sql, type Transaction } from "kysely";
import { AppError } from "../errors";

export interface IdentityAccount {
  readonly systemId: string;
  readonly externalId: string;
  readonly login: string;
  readonly attrs: Readonly<Record<string, unknown>>;
}

export type IdentityLookup =
  | { readonly account: IdentityAccount }
  | { readonly refusal: Extract<ImportMemberOrphan["reason"], `idp_account_${string}`> };

export interface IdentitySource {
  readonly system: string;
  readonly excluded: ReadonlySet<string>;
}

function fold(login: string): string {
  return login.trim().toLowerCase();
}

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

// One verdict per login on the account of the sign-in system a person can be created from. Only
// the latest snapshot counts: an account row alone may outlive a deleted account.
export async function lookupIdentityAccounts(
  db: DopuskDatabase | Transaction<DB>,
  source: IdentitySource,
  logins: readonly string[],
  lock: boolean,
): Promise<Map<string, IdentityLookup>> {
  const lookups = new Map<string, IdentityLookup>(
    logins.map((login) => [login, { refusal: "idp_account_missing" }]),
  );
  if (logins.length === 0) return lookups;
  const system = await db
    .selectFrom("target_system")
    .select("id")
    .where("code", "=", source.system)
    .executeTakeFirst();
  if (!system) return lookups;

  const username = sql<string>`lower(btrim(coalesce(nullif(btrim(${sql.ref("attrs")} ->> 'login'), ''), ${sql.ref("name")})) collate "und-x-icu")`;
  const objects = await db
    .selectFrom("external_object")
    .select(["external_id", "name", "attrs"])
    .where("system_id", "=", system.id)
    .where("kind", "=", "account")
    .where("parent_external_id", "=", "")
    .where(username, "in", logins.map(fold))
    .execute();
  const accounts = objects.flatMap((object): IdentityAccount[] => {
    const attrs =
      typeof object.attrs === "object" && object.attrs !== null && !Array.isArray(object.attrs)
        ? object.attrs
        : {};
    const login = nonEmpty(attrs.login) ?? nonEmpty(object.name);
    const isPerson =
      attrs.bot !== true &&
      attrs.tokenAccount !== true &&
      attrs.external !== true &&
      login !== null &&
      !source.excluded.has(normalizeEmail(login)) &&
      !source.excluded.has(normalizeEmail(object.external_id));
    return isPerson ? [{ systemId: system.id, externalId: object.external_id, login, attrs }] : [];
  });
  if (accounts.length === 0) return lookups;

  const externalIds = accounts.map((account) => account.externalId);
  let rowQuery = db
    .selectFrom("external_account")
    .select(["external_id", "person_id", "disabled_at"])
    .where("system_id", "=", system.id)
    .where("external_id", "in", externalIds);
  if (lock) {
    rowQuery = rowQuery.orderBy("id").forUpdate();
  }
  const rows = new Map((await rowQuery.execute()).map((row) => [row.external_id, row]));
  const signedIn = new Set(
    (
      await db
        .selectFrom("auth_account")
        .innerJoin("auth_user", "auth_user.id", "auth_account.user_id")
        .select("auth_account.account_id")
        .where("auth_account.account_id", "in", externalIds)
        .where("auth_user.person_id", "is not", null)
        .execute()
    ).map((row) => row.account_id),
  );

  for (const login of logins) {
    const named = accounts.filter((account) => fold(account.login) === fold(login));
    // The gateway account is the person's login, so only the exact spelling can be taken.
    if (!named.some((account) => account.login === login)) continue;
    const active = named.filter(
      (account) =>
        account.attrs.enabled !== false && rows.get(account.externalId)?.disabled_at == null,
    );
    const account = active.find((entry) => entry.login === login);
    if (!account) {
      lookups.set(login, { refusal: "idp_account_disabled" });
    } else if (active.length > 1) {
      lookups.set(login, { refusal: "idp_account_ambiguous" });
    } else if (
      rows.get(account.externalId)?.person_id != null ||
      signedIn.has(account.externalId)
    ) {
      lookups.set(login, { refusal: "idp_account_linked" });
    } else {
      lookups.set(login, { account });
    }
  }
  return lookups;
}

export async function linkIdentityAccount(
  trx: Transaction<DB>,
  account: IdentityAccount,
  personId: string,
): Promise<void> {
  const linked = await trx
    .insertInto("external_account")
    .values({
      system_id: account.systemId,
      external_id: account.externalId,
      login: account.login,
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
  if (!linked) {
    throw new AppError("conflict", "External account is already linked to a person", {
      reason: "account_linked",
    });
  }
}
