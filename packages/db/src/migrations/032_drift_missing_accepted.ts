import { type Kysely, sql } from "kysely";

export async function up<T>(db: Kysely<T>): Promise<void> {
  await sql`
    ALTER TABLE drift_event
      DROP CONSTRAINT drift_event_check2,
      ADD CONSTRAINT drift_event_check2 CHECK (
        resolution IS DISTINCT FROM 'accepted' OR kind IN ('extra', 'missing')
      )
  `.execute(db);
}

export async function down<T>(db: Kysely<T>): Promise<void> {
  // The previous constraint cannot hold an accepted missing item; the audit record keeps the acceptance.
  await sql`
    UPDATE drift_event SET resolution = 'disappeared'
    WHERE resolution = 'accepted' AND kind <> 'extra'
  `.execute(db);
  await sql`
    ALTER TABLE drift_event
      DROP CONSTRAINT drift_event_check2,
      ADD CONSTRAINT drift_event_check2 CHECK (
        resolution IS DISTINCT FROM 'accepted' OR kind = 'extra'
      )
  `.execute(db);
}
