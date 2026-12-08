import { type Kysely, sql } from "kysely";

export async function up<T>(db: Kysely<T>): Promise<void> {
  await sql`
    CREATE TABLE application (
      id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      slug         text NOT NULL UNIQUE CHECK (
        char_length(slug) BETWEEN 1 AND 64 AND slug ~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?$'
      ),
      name         text NOT NULL,
      mark         text CHECK (
        mark IS NULL OR (char_length(mark) BETWEEN 1 AND 32 AND mark ~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?$')
      ),
      description  text,
      created_at   timestamptz NOT NULL DEFAULT now(),
      updated_at   timestamptz NOT NULL DEFAULT now()
    )
  `.execute(db);

  await sql`
    ALTER TABLE entitlement
      ADD COLUMN application_id uuid REFERENCES application (id) ON DELETE SET NULL
  `.execute(db);

  await sql`
    CREATE INDEX entitlement_application_id_idx ON entitlement (application_id)
      WHERE application_id IS NOT NULL
  `.execute(db);
}

export async function down<T>(db: Kysely<T>): Promise<void> {
  await sql`ALTER TABLE entitlement DROP COLUMN application_id`.execute(db);
  await sql`DROP TABLE application`.execute(db);
}
