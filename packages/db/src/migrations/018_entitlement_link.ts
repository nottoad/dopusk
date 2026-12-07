import { type Kysely, sql } from "kysely";

export async function up<T>(db: Kysely<T>): Promise<void> {
  await sql`
    ALTER TABLE entitlement
      ADD COLUMN link text,
      ADD COLUMN link_mode text NOT NULL DEFAULT 'auto',
      ADD CONSTRAINT entitlement_link_mode_check CHECK (link_mode IN ('auto', 'manual', 'none')),
      ADD CONSTRAINT entitlement_manual_link_check CHECK ((link_mode = 'manual') = (link IS NOT NULL)),
      ADD CONSTRAINT entitlement_link_check CHECK (
        link IS NULL OR (char_length(link) <= 2048 AND link ~ '^https?://')
      )
  `.execute(db);
}

export async function down<T>(db: Kysely<T>): Promise<void> {
  await sql`ALTER TABLE entitlement DROP COLUMN link, DROP COLUMN link_mode`.execute(db);
}
