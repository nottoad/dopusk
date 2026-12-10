import { type Kysely, sql } from "kysely";

export async function up<T>(db: Kysely<T>): Promise<void> {
  await sql`
    ALTER TABLE external_account
      ADD COLUMN person_imported_at timestamptz,
      ADD CONSTRAINT external_account_person_imported_check
        CHECK (person_imported_at IS NULL OR person_id IS NOT NULL)
  `.execute(db);
}

export async function down<T>(db: Kysely<T>): Promise<void> {
  await sql`
    ALTER TABLE external_account
      DROP CONSTRAINT external_account_person_imported_check,
      DROP COLUMN person_imported_at
  `.execute(db);
}
