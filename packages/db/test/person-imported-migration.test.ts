import { expect, it } from "bun:test";
import { createTestDatabase } from "@dopusk/testing";
import { sql } from "kysely";

it("keeps an import marker only on a linked external account", async () => {
  const tdb = await createTestDatabase();
  try {
    const system = await tdb.appDb
      .insertInto("target_system")
      .values({ code: "import-test", name: "Import test", connector_type: "keycloak", mark: 0 })
      .returning("id")
      .executeTakeFirstOrThrow();
    const person = await tdb.appDb
      .insertInto("person")
      .values({ login: "import-test", full_name: "Import Test", kind: "employee" })
      .returning("id")
      .executeTakeFirstOrThrow();
    const account = await tdb.appDb
      .insertInto("external_account")
      .values({ system_id: system.id, external_id: "import-test", person_id: person.id })
      .returning("id")
      .executeTakeFirstOrThrow();
    await sql`UPDATE external_account SET person_imported_at = now() WHERE id = ${account.id}`.execute(
      tdb.appDb,
    );
    await expect(
      sql`UPDATE external_account SET person_id = NULL WHERE id = ${account.id}`.execute(tdb.appDb),
    ).rejects.toMatchObject({ code: "23514" });
    await sql`UPDATE external_account SET person_id = NULL, person_imported_at = NULL WHERE id = ${account.id}`.execute(
      tdb.appDb,
    );
  } finally {
    await tdb.stop();
  }
}, 120_000);
