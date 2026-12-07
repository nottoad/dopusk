import { type Kysely, sql } from "kysely";

export async function up<T>(db: Kysely<T>): Promise<void> {
  await sql`
    ALTER TABLE request_item
      ADD COLUMN peer_approval boolean NOT NULL DEFAULT false,
      DROP CONSTRAINT request_item_kind_check,
      DROP CONSTRAINT request_item_check1,
      ADD CONSTRAINT request_item_kind_check CHECK (kind IN ('grant', 'extension', 'level', 'revocation')),
      ADD CONSTRAINT request_item_check1 CHECK ((kind IN ('extension', 'level', 'revocation')) = (grant_id IS NOT NULL)),
      ADD CONSTRAINT request_item_level_check CHECK (kind <> 'level' OR level IS NOT NULL),
      ADD CONSTRAINT request_item_peer_approval_check CHECK (
        (NOT peer_approval OR kind IN ('level', 'revocation'))
        AND (kind <> 'revocation' OR peer_approval)
      )
  `.execute(db);

  await sql`
    CREATE UNIQUE INDEX request_item_open_change_uq ON request_item (grant_id)
    WHERE grant_id IS NOT NULL AND status IN ('pending', 'approved')
  `.execute(db);
}

export async function down<T>(db: Kysely<T>): Promise<void> {
  await sql`DROP INDEX request_item_open_change_uq`.execute(db);
  await sql`
    ALTER TABLE request_item
      DROP CONSTRAINT request_item_kind_check,
      DROP CONSTRAINT request_item_check1,
      DROP CONSTRAINT request_item_level_check,
      DROP CONSTRAINT request_item_peer_approval_check,
      DROP COLUMN peer_approval,
      ADD CONSTRAINT request_item_kind_check CHECK (kind IN ('grant', 'extension')),
      ADD CONSTRAINT request_item_check1 CHECK ((kind = 'extension') = (grant_id IS NOT NULL))
  `.execute(db);
}
