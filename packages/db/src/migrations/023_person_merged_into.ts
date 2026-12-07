import { type Kysely, sql } from "kysely";

export async function up<T>(db: Kysely<T>): Promise<void> {
  await sql`
    ALTER TABLE person
      ADD COLUMN merged_into bigint REFERENCES person (id),
      ADD CONSTRAINT person_merged_into_check CHECK (
        merged_into IS NULL OR (merged_into <> id AND status = 'disabled')
      )
  `.execute(db);
}

export async function down<T>(db: Kysely<T>): Promise<void> {
  await sql`
    ALTER TABLE person
      DROP CONSTRAINT person_merged_into_check,
      DROP COLUMN merged_into
  `.execute(db);
}
