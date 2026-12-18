import type { DB } from "@dopusk/db";
import type { Transaction } from "kysely";
import { closePasswordOrdersForAccount } from "../database-password/close";
import { AppError } from "../errors";

export async function clearPasswordAccountInstance(
  trx: Transaction<DB>,
  accountId: string,
  now: Date,
): Promise<void> {
  await closePasswordOrdersForAccount(trx, accountId, now);
  await trx
    .updateTable("yandex_mdb_password_state")
    .set({ role_oid: null })
    .where("external_account_id", "=", accountId)
    .execute();
}

export async function setExternalAccountPerson(
  trx: Transaction<DB>,
  accountId: string,
  personId: string | null,
  now: Date,
): Promise<void> {
  try {
    const account = await trx
      .selectFrom("external_account")
      .select("person_id")
      .where("id", "=", accountId)
      .forUpdate()
      .executeTakeFirst();
    await trx
      .updateTable("external_account")
      .set(
        personId === null ? { person_id: null, person_imported_at: null } : { person_id: personId },
      )
      .where("id", "=", accountId)
      .execute();
    if (account && account.person_id !== personId)
      await clearPasswordAccountInstance(trx, accountId, now);
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "23505" &&
      "constraint" in error &&
      error.constraint === "external_account_person_uq"
    ) {
      throw new AppError("conflict", "Person already has an account in this system", {
        reason: "person_has_account",
      });
    }
    throw error;
  }
}

export async function unlinkExternalAccount(
  trx: Transaction<DB>,
  input: {
    readonly accountId: string;
    readonly personId: string;
    readonly systemId: string;
    readonly now: Date;
    readonly missingInSnapshot: boolean;
    readonly entitlementIds?: readonly string[];
  },
): Promise<void> {
  await setExternalAccountPerson(trx, input.accountId, null, input.now);

  let closeAccountDrifts = trx
    .updateTable("drift_event")
    .set({ resolved_at: input.now, resolution: "disappeared", last_error: null })
    .where("external_account_id", "=", input.accountId)
    .where("resolved_at", "is", null);
  if (!input.missingInSnapshot) {
    // When the account still exists in the snapshot, extra membership drift remains actionable once re-linked.
    closeAccountDrifts = closeAccountDrifts.where("kind", "=", "account");
  }
  await closeAccountDrifts.execute();

  if (input.entitlementIds !== undefined && input.entitlementIds.length === 0) {
    return;
  }
  const clearMissingErrors = trx
    .updateTable("drift_event")
    .set({ last_error: null })
    .where("kind", "=", "missing")
    .where("resolved_at", "is", null)
    .where("last_error", "=", "account_missing")
    .where(
      "grant_id",
      "in",
      trx
        .selectFrom("access_grant")
        .select("id")
        .where("person_id", "=", input.personId)
        .where("status", "=", "active"),
    );
  if (input.entitlementIds !== undefined) {
    await clearMissingErrors.where("entitlement_id", "in", [...input.entitlementIds]).execute();
    return;
  }
  await clearMissingErrors
    .where(
      "entitlement_id",
      "in",
      trx.selectFrom("entitlement").select("id").where("system_id", "=", input.systemId),
    )
    .execute();
}
