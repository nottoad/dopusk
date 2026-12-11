import { type Kysely, sql } from "kysely";

export async function up<T>(db: Kysely<T>): Promise<void> {
  await sql`
    ALTER TABLE person
      ADD COLUMN owner_id bigint REFERENCES person (id),
      ADD COLUMN purpose text,
      ADD CONSTRAINT person_owner_check
        CHECK (owner_id IS NULL OR (kind = 'service' AND owner_id <> id)),
      ADD CONSTRAINT person_purpose_check
        CHECK (purpose IS NULL OR (owner_id IS NOT NULL AND char_length(btrim(purpose)) BETWEEN 1 AND 500))
  `.execute(db);

  await sql`
    CREATE INDEX person_owner_idx ON person (owner_id) WHERE owner_id IS NOT NULL
  `.execute(db);

  await sql`
    ALTER TABLE agent_token
      ADD COLUMN label text
        CHECK (label IS NULL OR char_length(btrim(label)) BETWEEN 1 AND 64)
  `.execute(db);
}

export async function down<T>(db: Kysely<T>): Promise<void> {
  await sql`ALTER TABLE agent_token DROP COLUMN label`.execute(db);
  await sql`DROP INDEX person_owner_idx`.execute(db);
  await sql`
    ALTER TABLE person
      DROP CONSTRAINT person_purpose_check,
      DROP CONSTRAINT person_owner_check,
      DROP COLUMN purpose,
      DROP COLUMN owner_id
  `.execute(db);
}
