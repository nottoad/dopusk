import type { DB } from "@dopusk/db";
import type { Transaction } from "kysely";

export interface PasswordOrderRows {
  readonly personId: string;
  readonly grantId: string;
  readonly account: { readonly id: string } | { readonly systemId: string };
  readonly order: { readonly id: string } | "open";
}

// Order, issuance and pickup take their rows in the order of the paths they cross (ADR-0022,
// invariant 5): person, account, grant, orders, password state. The person is taken FOR NO KEY
// UPDATE, so a path that holds the grant can still insert a row that references the person.
export async function lockPasswordOrderRows(
  trx: Transaction<DB>,
  rows: PasswordOrderRows,
): Promise<string | undefined> {
  await trx
    .selectFrom("person")
    .select("id")
    .where("id", "=", rows.personId)
    .forNoKeyUpdate()
    .execute();
  let accounts = trx.selectFrom("external_account").select("id");
  accounts =
    "id" in rows.account
      ? accounts.where("id", "=", rows.account.id)
      : accounts
          .where("person_id", "=", rows.personId)
          .where("system_id", "=", rows.account.systemId);
  const account = await accounts.forUpdate().executeTakeFirst();
  await trx
    .selectFrom("access_grant")
    .select("id")
    .where("id", "=", rows.grantId)
    .forUpdate()
    .execute();
  const orders = trx.selectFrom("database_password_order").select("id");
  if (rows.order !== "open") {
    await orders.where("id", "=", rows.order.id).forUpdate().execute();
  } else if (account) {
    await orders
      .where("external_account_id", "=", account.id)
      .where("delivered_at", "is", null)
      .where("closed_at", "is", null)
      .orderBy("id")
      .forUpdate()
      .execute();
  }
  if (!account) return undefined;
  await trx
    .selectFrom("yandex_mdb_password_state")
    .select("external_account_id")
    .where("external_account_id", "=", account.id)
    .forUpdate()
    .execute();
  return account.id;
}
