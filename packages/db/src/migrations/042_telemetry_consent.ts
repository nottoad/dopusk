import { type Kysely, sql } from "kysely";

// Usage statistics became opt-in: every installation asks an administrator again. The row is
// updated rather than deleted so the settings revision never moves backwards.
export async function up<T>(db: Kysely<T>): Promise<void> {
  await sql`UPDATE setting SET value = '{"enabled": null}'::jsonb WHERE key = 'telemetry'`.execute(
    db,
  );
  await sql`DELETE FROM setting WHERE key = 'telemetry_state'`.execute(db);
}

// The previous release sends reports when the row is missing, so an unanswered choice rolls back
// to off.
export async function down<T>(db: Kysely<T>): Promise<void> {
  await sql`
    INSERT INTO setting (key, value) VALUES ('telemetry', '{"enabled": false}'::jsonb)
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value
    WHERE setting.value->'enabled' = 'null'::jsonb
  `.execute(db);
}
