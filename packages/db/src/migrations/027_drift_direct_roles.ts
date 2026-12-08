import { type Kysely, sql } from "kysely";

export async function up<T>(db: Kysely<T>): Promise<void> {
  await sql`
    ALTER TABLE drift_event
      DROP CONSTRAINT drift_event_kind_check,
      DROP CONSTRAINT drift_event_check,
      ADD CONSTRAINT drift_event_kind_check CHECK (kind IN ('extra', 'missing', 'object', 'account', 'direct_role')),
      ADD CONSTRAINT drift_event_check CHECK (
           (kind = 'extra' AND entitlement_id IS NOT NULL AND external_account_id IS NOT NULL AND grant_id IS NULL)
        OR (kind = 'missing' AND entitlement_id IS NOT NULL AND grant_id IS NOT NULL)
        OR (kind = 'object' AND entitlement_id IS NOT NULL AND external_account_id IS NULL AND grant_id IS NULL)
        OR (kind = 'account' AND entitlement_id IS NULL AND external_account_id IS NOT NULL AND grant_id IS NULL)
        OR (kind = 'direct_role' AND entitlement_id IS NULL AND external_account_id IS NOT NULL AND grant_id IS NULL)
      )
  `.execute(db);

  await sql`
    CREATE UNIQUE INDEX drift_event_open_direct_role_uq ON drift_event (external_account_id)
      WHERE resolved_at IS NULL AND kind = 'direct_role'
  `.execute(db);

  await sql`
    ALTER TABLE reconcile_run ADD COLUMN direct_role_found integer NOT NULL DEFAULT 0
  `.execute(db);
}

export async function down<T>(db: Kysely<T>): Promise<void> {
  await sql`
    DELETE FROM outbox_task
    WHERE drift_event_id IN (SELECT id FROM drift_event WHERE kind = 'direct_role')
  `.execute(db);
  await sql`DELETE FROM drift_event WHERE kind = 'direct_role'`.execute(db);
  await sql`DROP INDEX drift_event_open_direct_role_uq`.execute(db);
  await sql`
    ALTER TABLE drift_event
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

  await sql`ALTER TABLE reconcile_run DROP COLUMN direct_role_found`.execute(db);
}
