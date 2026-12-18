import type { SystemConfig } from "@dopusk/config";
import { postgresConnectionSchema } from "@dopusk/connector-postgres/schema";
import type { DB, DopuskDatabase } from "@dopusk/db";
import type { Transaction } from "kysely";
import type { Clock } from "../clock";

export async function closePasswordOrdersForGrants(
  trx: Transaction<DB>,
  ids: readonly string[],
  now: Date,
): Promise<void> {
  if (ids.length === 0) return;
  await trx
    .updateTable("database_password_order")
    .set({ closed_at: now })
    .where("grant_id", "in", [...ids])
    .where("closed_at", "is", null)
    .where("delivered_at", "is", null)
    .execute();
}

export async function closePasswordOrdersForAccount(
  trx: Transaction<DB>,
  id: string,
  now: Date,
): Promise<void> {
  await trx
    .updateTable("database_password_order")
    .set({ closed_at: now })
    .where("external_account_id", "=", id)
    .where("closed_at", "is", null)
    .where("delivered_at", "is", null)
    .execute();
}

export async function closePasswordOrdersForPerson(
  trx: Transaction<DB>,
  id: string,
  now: Date,
): Promise<void> {
  await trx
    .updateTable("database_password_order")
    .set({ closed_at: now })
    .where("person_id", "=", id)
    .where("closed_at", "is", null)
    .where("delivered_at", "is", null)
    .execute();
}

export async function closePasswordOrdersForOtherMethods(
  db: DopuskDatabase,
  systems: readonly SystemConfig[],
  clock: Clock,
): Promise<void> {
  const passwordSystems = systems
    .filter((system) => {
      if (system.type !== "postgres") return false;
      const parsed = postgresConnectionSchema.safeParse(system.connection);
      return (
        parsed.success &&
        parsed.data.auth?.provider === "yandex_mdb" &&
        parsed.data.auth.method === "password"
      );
    })
    .map((system) => system.code);
  await db.transaction().execute(async (trx) => {
    let accounts = trx
      .selectFrom("external_account")
      .innerJoin("target_system", "target_system.id", "external_account.system_id")
      .select("external_account.id");
    if (passwordSystems.length > 0)
      accounts = accounts.where("target_system.code", "not in", passwordSystems);
    await trx
      .updateTable("database_password_order")
      .set({ closed_at: clock.now() })
      .where("external_account_id", "in", accounts)
      .where("closed_at", "is", null)
      .where("delivered_at", "is", null)
      .execute();
  });
}
