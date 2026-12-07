import { type Kysely, sql } from "kysely";

async function renameLevel<T>(db: Kysely<T>, from: string, to: string): Promise<void> {
  await sql`
    UPDATE entitlement AS e
    SET external_ref = (e.external_ref - ${from}::text)
      || jsonb_build_object(${to}::text, e.external_ref -> ${from}::text)
    FROM target_system AS s
    WHERE s.id = e.system_id
      AND s.connector_type = 'gitlab'
      AND jsonb_typeof(e.external_ref) = 'object'
      AND e.external_ref ? ${from}::text
  `.execute(db);

  await sql`
    UPDATE external_object AS m
    SET attrs = (m.attrs - ${from}::text)
      || jsonb_build_object(${to}::text, m.attrs -> ${from}::text)
    FROM target_system AS s
    WHERE s.id = m.system_id
      AND s.connector_type = 'gitlab'
      AND m.kind = 'membership'
      AND jsonb_typeof(m.attrs) = 'object'
      AND m.attrs ? ${from}::text
  `.execute(db);
}

export async function up<T>(db: Kysely<T>): Promise<void> {
  await renameLevel(db, "accessLevel", "level");
}

export async function down<T>(db: Kysely<T>): Promise<void> {
  await renameLevel(db, "level", "accessLevel");
}
