import { type Kysely, sql } from "kysely";

export async function up<T>(db: Kysely<T>): Promise<void> {
  await sql`
    ALTER TABLE target_system
      ADD COLUMN revision integer NOT NULL DEFAULT 1 CHECK (revision > 0)
  `.execute(db);
}

export async function down<T>(db: Kysely<T>): Promise<void> {
  await sql`ALTER TABLE target_system DROP COLUMN revision`.execute(db);
}
