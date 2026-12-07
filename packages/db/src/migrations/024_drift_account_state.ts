import { type Kysely, sql } from "kysely";

export async function up<T>(db: Kysely<T>): Promise<void> {
  await sql`
    ALTER TABLE drift_event
      ALTER COLUMN entitlement_id DROP NOT NULL,
      DROP CONSTRAINT drift_event_kind_check,
      DROP CONSTRAINT drift_event_check,
      ADD CONSTRAINT drift_event_kind_check CHECK (kind IN ('extra', 'missing', 'object', 'account')),
      ADD CONSTRAINT drift_event_check CHECK (
           (kind = 'extra' AND entitlement_id IS NOT NULL AND external_account_id IS NOT NULL AND grant_id IS NULL)
        OR (kind = 'missing' AND entitlement_id IS NOT NULL AND grant_id IS NOT NULL)
        OR (kind = 'object' AND entitlement_id IS NOT NULL AND external_account_id IS NULL AND grant_id IS NULL)
        OR (kind = 'account' AND entitlement_id IS NULL AND external_account_id IS NOT NULL AND grant_id IS NULL)
      )
  `.execute(db);

  await sql`
    CREATE UNIQUE INDEX drift_event_open_account_uq ON drift_event (external_account_id)
      WHERE resolved_at IS NULL AND kind = 'account'
  `.execute(db);

  await sql`
    ALTER TABLE reconcile_run ADD COLUMN account_found integer NOT NULL DEFAULT 0
  `.execute(db);
}

export async function down<T>(db: Kysely<T>): Promise<void> {
  await sql`
    DELETE FROM outbox_task
    WHERE operation IN ('enable_account', 'disable_account')
      AND payload->>'driftEventId' IN (SELECT id::text FROM drift_event WHERE kind = 'account')
  `.execute(db);
  await sql`DELETE FROM drift_event WHERE kind = 'account'`.execute(db);
  await sql`DROP INDEX drift_event_open_account_uq`.execute(db);
  await sql`
    ALTER TABLE drift_event
      DROP CONSTRAINT drift_event_kind_check,
      DROP CONSTRAINT drift_event_check,
      ALTER COLUMN entitlement_id SET NOT NULL,
      ADD CONSTRAINT drift_event_kind_check CHECK (kind IN ('extra', 'missing', 'object')),
      ADD CONSTRAINT drift_event_check CHECK (
           (kind = 'extra' AND external_account_id IS NOT NULL AND grant_id IS NULL)
        OR (kind = 'missing' AND grant_id IS NOT NULL)
        OR (kind = 'object' AND external_account_id IS NULL AND grant_id IS NULL)
      )
  `.execute(db);

  await sql`ALTER TABLE reconcile_run DROP COLUMN account_found`.execute(db);
}
