import { type Kysely, sql } from "kysely";

export async function up<T>(db: Kysely<T>): Promise<void> {
  await sql`ALTER TABLE request_item ADD COLUMN level text`.execute(db);
  await sql`ALTER TABLE access_grant ADD COLUMN level text`.execute(db);

  await sql`
    UPDATE access_grant AS g
    SET level = e.external_ref ->> 'level'
    FROM entitlement AS e
    WHERE e.id = g.entitlement_id
      AND g.status IN ('pending', 'active', 'revoking')
      AND jsonb_typeof(e.external_ref -> 'level') = 'string'
  `.execute(db);

  await sql`
    UPDATE request_item AS i
    SET level = e.external_ref ->> 'level'
    FROM entitlement AS e
    WHERE e.id = i.entitlement_id
      AND i.status IN ('pending', 'approved')
      AND jsonb_typeof(e.external_ref -> 'level') = 'string'
  `.execute(db);
}

export async function down<T>(db: Kysely<T>): Promise<void> {
  await sql`ALTER TABLE access_grant DROP COLUMN level`.execute(db);
  await sql`ALTER TABLE request_item DROP COLUMN level`.execute(db);
}
