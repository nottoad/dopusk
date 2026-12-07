import { type Kysely, sql } from "kysely";

export async function up<T>(db: Kysely<T>): Promise<void> {
  await sql`
    ALTER TABLE entitlement
      ADD COLUMN tags text[] NOT NULL DEFAULT '{}',
      ADD CONSTRAINT entitlement_tags_check CHECK (
        cardinality(tags) <= 10
        AND array_position(tags, NULL) IS NULL
        AND array_position(tags, '') IS NULL
      )
  `.execute(db);
  await sql`CREATE INDEX entitlement_tags_gin_idx ON entitlement USING gin (tags)`.execute(db);
}

export async function down<T>(db: Kysely<T>): Promise<void> {
  await sql`ALTER TABLE entitlement DROP COLUMN tags`.execute(db);
}
