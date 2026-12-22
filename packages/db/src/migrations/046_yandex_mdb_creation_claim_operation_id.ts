import { type Kysely, sql } from "kysely";

export async function up<T>(db: Kysely<T>): Promise<void> {
  await sql`ALTER TABLE yandex_mdb_creation_claim ADD COLUMN operation_id text`.execute(db);
}

export async function down<T>(db: Kysely<T>): Promise<void> {
  await sql`ALTER TABLE yandex_mdb_creation_claim DROP COLUMN operation_id`.execute(db);
}
