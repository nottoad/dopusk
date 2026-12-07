import { type Kysely, sql } from "kysely";

export async function up<T>(db: Kysely<T>): Promise<void> {
  await sql`
    ALTER TABLE drift_event
      DROP CONSTRAINT drift_event_kind_check,
      DROP CONSTRAINT drift_event_check,
      ADD CONSTRAINT drift_event_kind_check CHECK (kind IN ('extra', 'missing', 'object')),
      ADD CONSTRAINT drift_event_check CHECK (
           (kind = 'extra' AND external_account_id IS NOT NULL AND grant_id IS NULL)
        OR (kind = 'missing' AND grant_id IS NOT NULL)
        OR (kind = 'object' AND external_account_id IS NULL AND grant_id IS NULL)
      )
  `.execute(db);

  await sql`
    CREATE UNIQUE INDEX drift_event_open_object_uq ON drift_event (entitlement_id)
      WHERE resolved_at IS NULL AND kind = 'object'
  `.execute(db);

  await sql`
    ALTER TABLE reconcile_run ADD COLUMN object_found integer NOT NULL DEFAULT 0
  `.execute(db);
}

export async function down<T>(db: Kysely<T>): Promise<void> {
  await sql`
    ALTER TABLE drift_event
      DROP CONSTRAINT drift_event_kind_check,
      DROP CONSTRAINT drift_event_check,
      ADD CONSTRAINT drift_event_kind_check CHECK (kind IN ('extra', 'missing')),
      ADD CONSTRAINT drift_event_check CHECK (
           (kind = 'extra' AND external_account_id IS NOT NULL AND grant_id IS NULL)
        OR (kind = 'missing' AND grant_id IS NOT NULL)
      )
  `.execute(db);

  await sql`DROP INDEX drift_event_open_object_uq`.execute(db);
  await sql`ALTER TABLE reconcile_run DROP COLUMN object_found`.execute(db);
}
