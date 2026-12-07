import { type Kysely, sql } from "kysely";

export async function up<T>(db: Kysely<T>): Promise<void> {
  await sql`
    ALTER TABLE entitlement
      ADD COLUMN managed_by text NOT NULL DEFAULT 'dopusk',
      ADD CONSTRAINT entitlement_managed_by_check CHECK (managed_by IN ('dopusk', 'leads')),
      ADD CONSTRAINT entitlement_managed_by_reconcile_mode_check
        CHECK (managed_by = 'dopusk' OR reconcile_mode <> 'enforce')
  `.execute(db);
}

export async function down<T>(db: Kysely<T>): Promise<void> {
  await sql`ALTER TABLE entitlement DROP COLUMN managed_by`.execute(db);
}
