import { type Kysely, sql } from "kysely";

export async function up<T>(db: Kysely<T>): Promise<void> {
  await sql`ALTER TABLE request ADD COLUMN archived_at timestamptz`.execute(db);
}

export async function down<T>(db: Kysely<T>): Promise<void> {
  await sql`ALTER TABLE request DROP COLUMN archived_at`.execute(db);
}
