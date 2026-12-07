import type { DB } from "@dopusk/db";
import type { Transaction } from "kysely";
import { AppError } from "../errors";

export async function setExternalAccountPerson(
  trx: Transaction<DB>,
  accountId: string,
  personId: string | null,
): Promise<void> {
  try {
    await trx
      .updateTable("external_account")
      .set({ person_id: personId })
      .where("id", "=", accountId)
      .execute();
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
